//! Owner-only SSH over authenticated Aggregate signaling and a dedicated data channel.
use crate::cloud_rtc::create_peer;
use crate::config::{default_stun_servers, normalize_relays, HostConfig};
use crate::crypto::{
    generate_random_hex, nip44_conversation_key, parse_pubkey_hex, pubkey_hex_from_secret,
};
use crate::nostr_signal::{now_unix_ms, NostrSignalPool, SignalPayload};
use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use russh::keys::{ssh_key::LineEnding, Algorithm, PrivateKey};
use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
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
        meta.is_file() && meta.permissions().mode() & 0o077 == 0,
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
    // SAFETY: these calls return process IDs and do not dereference pointers.
    unsafe { libc::getuid() != 0 && libc::geteuid() != 0 && libc::getuid() == libc::geteuid() }
}

pub fn print_host_key(cfg_path: &Path) -> Result<()> {
    ensure!(unprivileged(), "run as the ordinary Aggregate Host account");
    let cfg = HostConfig::load(cfg_path)?;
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
    let key = load_host_key(&path)?;
    println!(
        "aggregate-{} {}",
        cfg.host_pubkey,
        key.public_key().to_openssh()?
    );
    Ok(())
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

pub struct Sessions {
    config: Option<Arc<russh::server::Config>>,
    attempted: HashMap<String, u64>,
    active: Option<JoinHandle<()>>,
    stop: watch::Sender<()>,
}

impl Sessions {
    pub fn new(host: &HostConfig, path: &Path) -> Self {
        let config = host
            .ssh_enabled
            .then(|| -> Result<_> {
                ensure!(unprivileged(), "SSH cannot run in a privileged daemon");
                Ok(crate::ssh_shell::config(load_host_key(&key_path(path))?))
            })
            .and_then(|result| match result {
                Ok(cfg) => Some(cfg),
                Err(err) => {
                    tracing::warn!("Aggregate SSH disabled: {err}");
                    None
                }
            });
        Self {
            config,
            attempted: HashMap::new(),
            active: None,
            stop: watch::channel(()).0,
        }
    }

    pub fn offer(
        &mut self,
        host: &HostConfig,
        pool: &NostrSignalPool,
        v: u8,
        sid: String,
        sdp: String,
        ts: u64,
    ) {
        let Some(config) = self.config.clone() else {
            return;
        };
        if v != 1 || !fresh(ts) || !crate::cloud::is_hex(&sid, 32) || !data_only(&sdp) {
            return;
        }
        self.attempted.retain(|_, expiry| now_unix_ms() <= *expiry);
        if self.attempted.len() >= 64
            || self.attempted.contains_key(&sid)
            || self.active.as_ref().is_some_and(|task| !task.is_finished())
        {
            return;
        }
        self.attempted
            .insert(sid.clone(), ts.saturating_add(WINDOW_MS));
        let owner = host.owner_pubkey.clone();
        let ice = host.ice_servers.clone();
        let pool = pool.clone();
        let mut stop = self.stop.subscribe();
        self.active = Some(tokio::spawn(async move {
            let Ok(pc) = create_peer(ice).await else {
                return;
            };
            let result = tokio::select! {
                _ = stop.changed() => Ok(()),
                res = timeout(MAX_SESSION, async {
                    let wire = timeout(CONNECT, host_handshake(&pc, &pool, &owner, sid, sdp)).await??;
                    tracing::info!(%owner, "Authenticated Aggregate SSH transport opened");
                    let (stream, bridge) = tokio::io::duplex(64 * 1024);
                    let (r, w) = io::split(bridge);
                    let run = async {
                        let (_, session) = russh::server::start_stream(config, stream, crate::ssh_shell::Shell::default()).await?;
                        session.await?;
                        Ok::<(), anyhow::Error>(())
                    };
                    tokio::try_join!(wire.pump(r, w), run).map(|_| ())
                }) => res.unwrap_or_else(|e| Err(e.into())),
            };
            let _ = timeout(Duration::from_secs(2), pc.close()).await;
            if let Err(e) = result {
                tracing::debug!("Aggregate SSH session ended: {e}");
            }
        }));
    }

    pub fn disconnect(&self) {
        self.stop.send_replace(());
    }
    pub async fn shutdown(self) {
        self.disconnect();
        if let Some(task) = self.active {
            let _ = task.await;
        }
    }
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
            result = async { tokio::try_join!(outgoing, incoming).map(|_| ()) } => result,
            _ = self.closed.changed() => Ok(()),
        }
    }
}

async fn host_handshake(
    pc: &RTCPeerConnection,
    pool: &NostrSignalPool,
    owner: &str,
    sid: String,
    sdp: String,
) -> Result<Wire> {
    // SDP and its ephemeral DTLS fingerprint came from the owner’s signed,
    // encrypted Nostr offer. WebRTC verifies possession of that DTLS key.
    let (tx, mut rx) = mpsc::channel(1);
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
    pc.set_remote_description(RTCSessionDescription::offer(sdp)?)
        .await?;
    let answer = pc.create_answer(None).await?;
    let sdp = gather(pc, answer).await?;
    pool.publish_payload_to(
        owner,
        &SignalPayload::SshAnswer {
            v: 1,
            session_id: sid,
            sdp,
            ts: now_unix_ms(),
        },
        vec![],
    )?;
    let wire = rx.recv().await.context("missing SSH channel")?;
    wire.open().await?;
    Ok(wire)
}

async fn gather(pc: &RTCPeerConnection, desc: RTCSessionDescription) -> Result<String> {
    let mut done = pc.gathering_complete_promise().await;
    pc.set_local_description(desc).await?;
    let _ = timeout(Duration::from_secs(6), done.recv()).await;
    let desc = pc.local_description().await.context("missing local SDP")?;
    ensure!(data_only(&desc.sdp), "invalid SSH SDP");
    Ok(desc.sdp)
}

pub async fn proxy(
    host: String,
    owner_file: &Path,
    relays: Vec<String>,
    ice: Vec<String>,
) -> Result<()> {
    let host = parse_pubkey_hex(&host)?;
    let input = secret_text(owner_file, 512)?;
    let secret = if input.trim().to_ascii_lowercase().starts_with("nsec1") {
        let (hrp, key) = bech32::decode(input.trim()).context("invalid nsec")?;
        let key = Zeroizing::new(key);
        ensure!(hrp.as_str() == "nsec" && key.len() == 32, "invalid nsec");
        Zeroizing::new(hex::encode(&*key))
    } else {
        Zeroizing::new(input.trim().to_string())
    };
    let owner = pubkey_hex_from_secret(&secret)?;
    ensure!(host != owner, "the owner key is not the Aggregate host key");
    let key = nip44_conversation_key(&secret, &host)?;
    let (pool, mut inbound, _workers) = NostrSignalPool::start(
        normalize_relays(&relays),
        secret.to_string(),
        owner,
        host.clone(),
        key,
    );
    let pc = create_peer(if ice.is_empty() {
        default_stun_servers()
    } else {
        ice
    })
    .await?;
    let result = async {
        let dc = pc.create_data_channel(LABEL, None).await?;
        let wire = Wire::attach(dc).await;
        let sid = generate_random_hex(16);
        let offer = gather(&pc, pc.create_offer(None).await?).await?;
        let payload = SignalPayload::SshOffer { v: 1, session_id: sid.clone(), sdp: offer, ts: now_unix_ms() };
        let answer = timeout(CONNECT, async {
            let mut resends = tokio::time::interval(Duration::from_secs(2));
            loop {
                tokio::select! {
                    _ = resends.tick() => pool.publish_payload(&payload, vec![])?,
                    msg = inbound.recv() => {
                        let signal = msg.context("no signaling relays")?;
                        if signal.is_owner && signal.sender_pubkey == host {
                            if let SignalPayload::SshAnswer { v: 1, session_id, sdp, ts } = signal.payload {
                                if session_id == sid && fresh(ts) && data_only(&sdp) { break Ok::<_, anyhow::Error>(sdp); }
                            }
                        }
                    }
                }
            }
        }).await.context("SSH host did not answer; check opt-in, host key and relays")??;
        pc.set_remote_description(RTCSessionDescription::answer(answer)?).await?;
        timeout(CONNECT, wire.open()).await.context("SSH data channel did not open")??;
        drop(pool);
        // tokio's stdin uses an uncancellable blocking runtime job. A detached
        // OS thread lets the ProxyCommand exit promptly on a remote close.
        let (reader, mut writer) = io::duplex(CHUNK * 2);
        let runtime = tokio::runtime::Handle::current();
        std::thread::spawn(move || {
            let mut src = std::io::stdin().lock();
            let mut buf = [0; CHUNK];
            while let Ok(n) = src.read(&mut buf) {
                if n == 0 || runtime.block_on(writer.write_all(&buf[..n])).is_err() { break; }
            }
        });
        wire.pump(reader, io::stdout()).await
    }.await;
    let _ = timeout(Duration::from_secs(2), pc.close()).await;
    result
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
        assert!(!crate::nostr_signal::is_payload_allowed_for_non_owner(
            &SignalPayload::SshOffer {
                v: 1,
                session_id: "x".into(),
                sdp: String::new(),
                ts: now_unix_ms()
            }
        ));
    }
}
