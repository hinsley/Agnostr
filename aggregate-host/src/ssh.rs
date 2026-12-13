//! Only a device approved by the host owner can open an SSH session.
mod access;
mod client;
mod network;
use crate::cloud::is_hex;
use crate::config::HostConfig;
use crate::crypto::generate_random_hex;
use crate::nostr_signal::InboundSignal;
use crate::nostr_signal::{now_unix_ms, NostrSignalPool, SignalPayload};
pub use access::enable;
use access::Access;
use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
pub use client::{enroll, proxy};
use network::{Network, Relay};
use russh::keys::{ssh_key::LineEnding, Algorithm, PrivateKey};
use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{self, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{mpsc, watch},
    task::JoinHandle,
    time::{sleep, timeout},
};
use webrtc::{
    data_channel::{data_channel_state::RTCDataChannelState, RTCDataChannel},
    peer_connection::{sdp::session_description::RTCSessionDescription, RTCPeerConnection},
};
use zeroize::Zeroizing;

const LABEL: &str = "aggregate-ssh-v1";
const WINDOW_MS: u64 = 30_000;
const CONNECT: Duration = Duration::from_secs(24);
const MAX_SESSION: Duration = Duration::from_secs(8 * 3600);
const CHUNK: usize = 8192;
const MAX_SDP: usize = 24000;
const MAX_BUFFER: usize = 128 * 1024;

fn key_path(cfg: &Path) -> PathBuf {
    cfg.with_extension("ssh_ed25519")
}

fn private_file(path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file()
            && meta.uid() == unsafe { libc::geteuid() }
            && meta.permissions().mode() & 0o077 == 0,
        "key file must be private (chmod 600)"
    );
    Ok(file)
}

fn secret_text(path: &Path, max: u64) -> Result<Zeroizing<String>> {
    let mut s = Zeroizing::new(String::new());
    private_file(path)?.take(max + 1).read_to_string(&mut s)?;
    ensure!(s.len() as u64 <= max, "key file too large");
    Ok(s)
}

pub(crate) fn unprivileged() -> bool {
    unsafe { libc::getuid() != 0 && libc::geteuid() != 0 && libc::getuid() == libc::geteuid() }
}

pub fn print_host_key(cfg_path: &Path) -> Result<()> {
    ensure!(unprivileged(), "run as the ordinary Aggregate Host account");
    let cfg = HostConfig::load(cfg_path)?;
    let key = ensure_host_key(cfg_path)?;
    println!(
        "aggregate-{} {}",
        cfg.host_pubkey,
        key.public_key().to_openssh()?
    );
    Ok(())
}

fn ensure_host_key(cfg_path: &Path) -> Result<PrivateKey> {
    let path = key_path(cfg_path);
    if !path.exists() {
        let key = PrivateKey::random(&mut ssh_rand::rng(), Algorithm::Ed25519)?;
        let mut f = tempfile::NamedTempFile::new_in(
            path.parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )?;
        f.write_all(key.to_openssh(LineEnding::LF)?.as_bytes())?;
        f.as_file().sync_all()?;
        match f.persist_noclobber(&path) {
            Ok(_) => (),
            Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.into()),
        }
    }
    load_host_key(&path)
}

fn load_host_key(path: &Path) -> Result<PrivateKey> {
    let pem = secret_text(path, 4096)?;
    let key = PrivateKey::from_openssh(pem.as_bytes())?;
    ensure!(
        key.algorithm() == Algorithm::Ed25519 && !key.is_encrypted(),
        "expected unencrypted dedicated Ed25519 host key"
    );
    Ok(key)
}

fn fresh(ts: u64) -> bool {
    now_unix_ms().abs_diff(ts) <= WINDOW_MS
}

fn data_only(sdp: &str) -> bool {
    if sdp.len() > MAX_SDP {
        return false;
    }
    let mut lines = sdp.lines().filter(|l| l.starts_with("m="));
    lines
        .next()
        .is_some_and(|l| l.starts_with("m=application "))
        && lines.next().is_none()
}

struct Wire {
    dc: Arc<RTCDataChannel>,
    frames: mpsc::Receiver<Bytes>,
    closed: watch::Receiver<()>,
}

impl Wire {
    async fn attach(dc: Arc<RTCDataChannel>) -> Self {
        let (tx, frames) = mpsc::channel(64);
        let (end, closed) = watch::channel(());
        let error = end.clone();
        dc.on_message(Box::new(move |msg| {
            let tx = tx.clone();
            let error = error.clone();
            Box::pin(async move {
                if msg.is_string || msg.data.is_empty() || msg.data.len() > CHUNK + 1 {
                    error.send_replace(());
                } else {
                    let _ = tx.send(msg.data).await;
                }
            })
        }));
        dc.on_close(Box::new(move || {
            end.send_replace(());
            Box::pin(async {})
        }));
        Self { dc, frames, closed }
    }

    async fn open(&self) -> Result<()> {
        loop {
            match self.dc.ready_state() {
                RTCDataChannelState::Open => return Ok(()),
                RTCDataChannelState::Closing | RTCDataChannelState::Closed => {
                    bail!("SSH data channel closed")
                }
                _ => sleep(Duration::from_millis(10)).await,
            }
        }
    }

    async fn pump<R, W>(mut self, mut read: R, mut write: W) -> Result<()>
    where
        R: AsyncRead + Unpin,
        W: AsyncWrite + Unpin,
    {
        let dc = Arc::clone(&self.dc);
        let outgoing = async {
            let mut buf = [0; CHUNK + 1];
            loop {
                let n = read.read(&mut buf[1..]).await?;
                buf[0] = u8::from(n > 0);
                timeout(CONNECT, async {
                    while dc.buffered_amount().await > MAX_BUFFER {
                        sleep(Duration::from_millis(8)).await;
                    }
                    dc.send(&Bytes::copy_from_slice(&buf[..n + 1])).await
                })
                .await??;
                if n == 0 {
                    return Ok::<_, anyhow::Error>(());
                }
            }
        };
        let incoming = async {
            while let Some(frame) = self.frames.recv().await {
                match frame.as_ref() {
                    [0] => {
                        write.shutdown().await?;
                        return Ok::<_, anyhow::Error>(());
                    }
                    [1, data @ ..] if !data.is_empty() => {
                        write.write_all(data).await?;
                        write.flush().await?;
                    }
                    _ => bail!("malformed SSH transport frame"),
                }
            }
            Ok(())
        };
        tokio::select! {
            result = outgoing => result,
            result = incoming => result,
            _ = self.closed.changed() => Ok(()),
        }
    }
}

async fn gather(pc: &RTCPeerConnection, desc: RTCSessionDescription) -> Result<String> {
    let mut done = pc.gathering_complete_promise().await;
    pc.set_local_description(desc).await?;
    let _ = timeout(Duration::from_secs(6), done.recv()).await;
    let desc = pc.local_description().await.context("missing local SDP")?;
    ensure!(data_only(&desc.sdp), "invalid SSH SDP");
    Ok(desc.sdp)
}

enum Transport {
    Direct(Wire),
    Relayed(Box<Relay>),
}

impl Transport {
    async fn pump<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
        self,
        pc: Option<&RTCPeerConnection>,
        read: R,
        write: W,
    ) -> Result<()> {
        match self {
            Self::Direct(wire) => {
                use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState as State;
                let pc = pc.context("missing SSH connection")?;
                let lost = async {
                    loop {
                        if matches!(
                            pc.connection_state(),
                            State::Disconnected | State::Failed | State::Closed
                        ) {
                            return;
                        }
                        sleep(Duration::from_millis(200)).await;
                    }
                };
                tokio::select! {
                    result = wire.pump(read, write) => result,
                    _ = lost => bail!("SSH connection lost"),
                }
            }
            Self::Relayed(relay) => relay.pump(read, write).await,
        }
    }
}

struct Active {
    client: String,
    task: JoinHandle<()>,
    connected: Arc<std::sync::atomic::AtomicBool>,
}

pub struct Sessions {
    access: Option<Access>,
    attempted: HashMap<String, u64>,
    active: Option<Active>,
    stop: watch::Sender<()>,
}

impl Sessions {
    pub fn new(host: &HostConfig, path: &Path) -> Self {
        let access =
            host.ssh
                .as_ref()
                .and_then(|settings| match Access::load(host, path, settings) {
                    Ok(access) => Some(access),
                    Err(err) => {
                        tracing::warn!("Aggregate SSH disabled: {err}");
                        None
                    }
                });
        Self {
            access,
            attempted: HashMap::new(),
            active: None,
            stop: watch::channel(()).0,
        }
    }

    pub fn enabled(&self) -> bool {
        self.access.is_some()
    }

    fn active_client(&self) -> Option<&str> {
        self.active
            .as_ref()
            .filter(|a| !a.task.is_finished())
            .map(|a| a.client.as_str())
    }

    pub fn connected(&self) -> Option<&str> {
        self.active
            .as_ref()
            .filter(|a| a.connected.load(std::sync::atomic::Ordering::Acquire))?;
        self.active_client()
    }

    pub fn offer(&mut self, host: &HostConfig, pool: &NostrSignalPool, inbound: InboundSignal) {
        let Some(access) = self.access.as_ref() else {
            return;
        };
        let SignalPayload::SshOffer {
            v: 1,
            session_id: sid,
            grant_id,
            relay,
            sdp,
            ts,
        } = inbound.payload
        else {
            return;
        };
        let client = inbound.sender_pubkey;
        if !access.permits(&client, &grant_id) || !fresh(ts) || !is_hex(&sid, 32) {
            return;
        }
        let network = access.network.clone();
        let fallback = relay.is_some() && relay == network.relay_id();
        if !(data_only(&sdp) || sdp.is_empty() && fallback) || network.relay_only && !fallback {
            return;
        }
        self.attempted.retain(|_, expiry| now_unix_ms() <= *expiry);
        if self.attempted.len() >= 64 || self.attempted.contains_key(&sid) {
            return;
        }
        if self.active_client().is_some() {
            if self.connected().is_some() {
                let _ = pool.publish_payload_to(
                    &client,
                    &SignalPayload::SshBusy {
                        v: 1,
                        session_id: sid,
                        ts: now_unix_ms(),
                    },
                    vec![],
                );
            }
            return;
        }
        self.attempted
            .insert(sid.clone(), ts.saturating_add(WINDOW_MS));
        let config = access.config.clone();
        let pool = pool.clone();
        let host = host.host_pubkey.clone();
        let mut stop = self.stop.subscribe();
        let connected = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let status = connected.clone();
        let peer = client.clone();
        let task = tokio::spawn(async move {
            let mut pc = None;
            let run = async {
                let wire = timeout(CONNECT, async {
                    let mut incoming = None;
                    let mut answer = String::new();
                    if !network.relay_only && !sdp.is_empty() {
                        pc = Some(network.peer().await?);
                        let rtc = pc.as_ref().unwrap();
                        incoming = Some(accept_channel(rtc));
                        rtc.set_remote_description(RTCSessionDescription::offer(sdp)?)
                            .await?;
                        answer = gather(rtc, rtc.create_answer(None).await?).await?;
                    }
                    let nonce = fallback.then(|| generate_random_hex(32));
                    let reply = SignalPayload::SshAnswer {
                        v: 1,
                        session_id: sid.clone(),
                        relay_nonce: nonce.clone(),
                        sdp: answer,
                        ts: now_unix_ms(),
                    };
                    pool.publish_payload_to(&peer, &reply, vec![])?;
                    let direct = async {
                        let Some(mut rx) = incoming else {
                            return std::future::pending().await;
                        };
                        let mut wire = rx.recv().await.context("missing SSH channel")?;
                        wire.open().await?;
                        let ready = wire.frames.recv().await.context("SSH peer closed")?;
                        ensure!(ready.as_ref() == [2], "invalid SSH channel preface");
                        Ok::<_, anyhow::Error>(Transport::Direct(wire))
                    };
                    let relay = async {
                        let Some(nonce) = nonce else {
                            return std::future::pending().await;
                        };
                        if pc.is_some() {
                            sleep(Duration::from_secs(7)).await;
                        }
                        let stream = Relay::connect(
                            &network,
                            &inbound.conversation_key,
                            &peer,
                            &host,
                            &sid,
                            &nonce,
                            true,
                        )
                        .await?;
                        Ok::<_, anyhow::Error>(Transport::Relayed(Box::new(stream)))
                    };
                    tokio::pin!(direct, relay);
                    let mut retry = tokio::time::interval(Duration::from_secs(2));
                    retry.tick().await;
                    loop {
                        tokio::select! {
                            wire = &mut direct => break wire,
                            wire = &mut relay => break wire,
                            _ = retry.tick() => pool.publish_payload_to(&peer, &reply, vec![])?,
                        }
                    }
                })
                .await??;
                tracing::info!(client=%peer, "Authenticated Aggregate SSH transport opened");
                let (stream, bridge) = io::duplex(64 * 1024);
                let (r, w) = io::split(bridge);
                let ssh = async {
                    let handler = crate::ssh_shell::Shell::new(status);
                    let (_, session) = russh::server::start_stream(config, stream, handler).await?;
                    session.await?;
                    Ok::<(), anyhow::Error>(())
                };
                tokio::try_join!(wire.pump(pc.as_ref(), r, w), ssh).map(|_| ())
            };
            let result = tokio::select! {
                _ = stop.changed() => Ok(()),
                res = timeout(MAX_SESSION, run) => res.unwrap_or_else(|e| Err(e.into())),
            };
            if let Some(pc) = pc {
                let _ = timeout(Duration::from_secs(2), pc.close()).await;
            }
            if let Err(err) = result {
                tracing::debug!("Aggregate SSH session ended: {err}");
            }
        });
        self.active = Some(Active {
            client,
            task,
            connected,
        });
    }

    pub fn disconnect(&self) {
        self.stop.send_replace(());
    }
    pub async fn shutdown(mut self) {
        self.end_session().await;
    }

    async fn end_session(&mut self) {
        self.disconnect();
        if let Some(active) = self.active.take() {
            let _ = active.task.await;
        }
    }
}

fn accept_channel(pc: &RTCPeerConnection) -> mpsc::Receiver<Wire> {
    let (tx, rx) = mpsc::channel(1);
    let first = Arc::new(std::sync::atomic::AtomicBool::new(true));
    pc.on_data_channel(Box::new(move |dc| {
        let tx = tx.clone();
        let first = first.clone();
        Box::pin(async move {
            if dc.label() != LABEL
                || !dc.ordered()
                || dc.max_retransmits().is_some()
                || dc.max_packet_lifetime().is_some()
                || !first.swap(false, std::sync::atomic::Ordering::Relaxed)
            {
                let _ = dc.close().await;
                return;
            }
            let _ = tx.send(Wire::attach(dc).await).await;
        })
    }));
    rx
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_media_or_oversized_signaling_and_old_attempts() {
        assert!(data_only(
            "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
        ));
        assert!(!data_only("m=application 9 a\nm=audio 9 b"));
        assert!(!data_only(
            &("m=application ".to_string() + &"x".repeat(MAX_SDP))
        ));
        assert!(fresh(now_unix_ms()));
        assert!(!fresh(now_unix_ms() - WINDOW_MS - 1));
    }
}
