use crate::cloud::{is_hex, shared_id, Store, MAX_OBJECT_BYTES};
use crate::config::HostConfig;
use crate::nostr_signal::{now_unix_ms, NostrSignalPool, SignalPayload};
use anyhow::{ensure, Context, Result};
use bytes::Bytes;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};
use tokio::{
    sync::{mpsc, watch},
    task::JoinHandle,
    time::{sleep, timeout},
};
use tracing::{debug, warn};
use webrtc::api::APIBuilder;
use webrtc::data_channel::{data_channel_message::DataChannelMessage, RTCDataChannel};
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::{
    configuration::RTCConfiguration, sdp::session_description::RTCSessionDescription,
    RTCPeerConnection,
};

const LABEL: &str = "agnostr-cloud-v1";
const FRAME: usize = 16 * 1024;
const MAX_BUFFER: usize = 512 * 1024;
const IDLE: Duration = Duration::from_secs(60);
const CONNECT: Duration = Duration::from_secs(24);

pub struct Sessions {
    store: Option<Store>,
    workers: HashMap<String, (bool, JoinHandle<()>)>,
    stop: watch::Sender<()>,
    window: Instant,
    pickup_count: usize,
}

impl Sessions {
    pub fn new(cfg: &mut HostConfig, path: &Path) -> Self {
        let store = if cfg.cloud.quota_bytes == 0 {
            None
        } else {
            match Store::new(&cfg.cloud, path, &cfg.owner_pubkey) {
                Ok(store) => Some(store),
                Err(e) => {
                    warn!("Cannot enable cloud storage: {e}");
                    // Report the storage as offline without changing the saved quota.
                    cfg.cloud.quota_bytes = 0;
                    None
                }
            }
        };
        Self {
            store,
            workers: HashMap::new(),
            stop: watch::channel(()).0,
            window: Instant::now(),
            pickup_count: 0,
        }
    }

    pub fn offer(
        &mut self,
        cfg: &HostConfig,
        pool: &NostrSignalPool,
        sender: String,
        payload: SignalPayload,
    ) {
        let store = self.store.clone();
        let (sid, sdp, token) = match payload {
            SignalPayload::CloudOffer {
                v: 1,
                session_id,
                sdp,
                ..
            } if sender == cfg.owner_pubkey => (session_id, sdp, None),
            SignalPayload::PickupOffer {
                v: 1,
                session_id,
                sdp,
                token,
                ..
            } if store.is_some() => (session_id, sdp, Some(token)),
            _ => return,
        };
        let pickup = token.is_some();
        self.workers.retain(|_, (_, task)| !task.is_finished());
        if !is_hex(&sid, 32)
            || sdp.len() > 32768
            || self.workers.contains_key(&sid)
            || self.workers.values().filter(|(p, _)| *p == pickup).count() >= 4
        {
            return;
        }
        if pickup {
            if self.window.elapsed() >= Duration::from_secs(60) {
                self.window = Instant::now();
                self.pickup_count = 0;
            }
            if self.pickup_count >= 24 {
                return;
            }
            self.pickup_count += 1;
        }
        let pool = pool.clone();
        let servers = cfg.ice_servers.clone();
        let mut stop = self.stop.subscribe();
        let session_id = sid.clone();
        let task = tokio::spawn(async move {
            let run = async {
                // Reject unknown file tokens before starting ICE or sending anything to the requester.
                if let Some(token) = token {
                    if !store
                        .as_ref()
                        .context("cloud disabled")?
                        .shared_exists(&token)
                        .await?
                    {
                        return Ok(());
                    }
                }
                let pc = create_peer(servers).await?;
                let result = tokio::select! {
                    _ = stop.changed() => Ok(()),
                    result = async {
                        let (answer, mut ready) = timeout(CONNECT, answer_offer(&pc, sdp)).await??;
                        let payload = SignalPayload::CloudAnswer {
                            v: 1,
                            session_id,
                            sdp: answer,
                            ts: now_unix_ms(),
                        };
                        pool.publish_payload_to(&sender, &payload, vec![])?;
                        let channel = timeout(CONNECT, ready.recv()).await?.context("cloud channel closed")?;
                        let locality = if pickup { None } else { crate::rtc::owner_is_local(&pc).await };
                        channel.serve(store, pickup, locality).await
                    } => result
                };
                let _ = timeout(Duration::from_secs(2), pc.close()).await;
                result
            };
            if let Err(e) = run.await {
                debug!("Cloud session ended: {e}");
            }
        });
        self.workers.insert(sid, (pickup, task));
    }

    pub async fn shutdown(self) {
        let _ = self.stop.send(());
        for (_, (_, task)) in self.workers {
            let _ = task.await;
        }
    }
}

pub(crate) async fn create_peer(servers: Vec<String>) -> Result<RTCPeerConnection> {
    let ice_servers = if servers.is_empty() {
        Vec::new()
    } else {
        vec![RTCIceServer {
            urls: servers,
            ..Default::default()
        }]
    };
    Ok(APIBuilder::new()
        .build()
        .new_peer_connection(RTCConfiguration {
            ice_servers,
            ..Default::default()
        })
        .await?)
}

async fn answer_offer(
    pc: &RTCPeerConnection,
    sdp: String,
) -> Result<(String, mpsc::Receiver<Channel>)> {
    let mut media = sdp.lines().filter(|line| line.starts_with("m="));
    ensure!(
        media
            .next()
            .is_some_and(|l| l.starts_with("m=application "))
            && media.next().is_none(),
        "expected a data-only offer"
    );
    let (tx, rx) = mpsc::channel(1);
    let taken = Arc::new(AtomicBool::new(false));
    pc.on_data_channel(Box::new(move |dc| {
        let tx = tx.clone();
        let taken = taken.clone();
        Box::pin(async move {
            if dc.label() != LABEL || taken.swap(true, Ordering::Relaxed) {
                let _ = dc.close().await;
                return;
            }
            let (send, recv) = mpsc::channel(32);
            let (close, closed) = watch::channel(());
            dc.on_message(Box::new(move |msg| {
                let send = send.clone();
                Box::pin(async move {
                    let _ = send.send(msg).await;
                })
            }));
            dc.on_close(Box::new(move || {
                let _ = close.send(());
                Box::pin(async {})
            }));
            let _ = tx.send(Channel { dc, recv, closed }).await;
        })
    }));
    pc.set_remote_description(RTCSessionDescription::offer(sdp)?)
        .await?;
    let mut done = pc.gathering_complete_promise().await;
    let answer = pc.create_answer(None).await?;
    pc.set_local_description(answer).await?;
    let _ = timeout(Duration::from_secs(4), done.recv()).await;
    let desc = pc
        .local_description()
        .await
        .context("missing local description")?;
    Ok((desc.sdp, rx))
}

#[derive(Deserialize, Debug)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Request {
    Locality,
    Stat,
    List {
        after: String,
    },
    Get {
        id: String,
    },
    Remove {
        id: String,
    },
    Put {
        id: String,
        size: usize,
        expected: Option<String>,
        #[serde(default)]
        shared: bool,
    },
    Pickup {
        token: String,
    },
}

struct Channel {
    dc: Arc<RTCDataChannel>,
    recv: mpsc::Receiver<DataChannelMessage>,
    closed: watch::Receiver<()>,
}

impl Channel {
    async fn next(&mut self) -> Result<DataChannelMessage> {
        tokio::select! {
            _ = self.closed.changed() => anyhow::bail!("cloud channel closed"),
            msg = timeout(IDLE,self.recv.recv()) => msg?.context("cloud channel closed"),
        }
    }

    async fn read(&mut self, size: usize) -> Result<Vec<u8>> {
        ensure!((1..=MAX_OBJECT_BYTES).contains(&size), "invalid size");
        self.dc.send_text(r#"{"ready":true}"#).await?;
        let mut data = Vec::with_capacity(size);
        while data.len() < size {
            let msg = self.next().await?;
            ensure!(
                !msg.is_string
                    && !msg.data.is_empty()
                    && msg.data.len() <= FRAME
                    && data.len() + msg.data.len() <= size,
                "invalid data frame"
            );
            data.extend_from_slice(&msg.data);
        }
        Ok(data)
    }

    async fn send(&self, data: Vec<u8>, pickup: bool) -> Result<()> {
        let size = data.len();
        self.dc
            .send_text(format!(r#"{{"ok":true,"size":{size}}}"#))
            .await?;
        let mut data = Bytes::from(data);
        let started = Instant::now();
        while !data.is_empty() {
            if self.dc.buffered_amount().await > MAX_BUFFER {
                let wait = Instant::now();
                while self.dc.buffered_amount().await > MAX_BUFFER / 2 {
                    ensure!(
                        wait.elapsed() < IDLE && !self.closed.has_changed().unwrap_or(true),
                        "cloud send stalled"
                    );
                    sleep(Duration::from_millis(8)).await;
                }
            }
            if pickup && data.len() % (256 * 1024) < FRAME {
                // Limit each shared download to 8 MiB per second.
                let elapsed = Duration::from_secs_f64((size - data.len()) as f64 / 8388608.0);
                if elapsed > started.elapsed() {
                    sleep(elapsed.saturating_sub(started.elapsed())).await;
                }
            }
            let frame = data.split_to(FRAME.min(data.len()));
            self.dc.send(&frame).await?;
        }
        Ok(())
    }

    async fn dispatch(
        &mut self,
        store: Option<&Store>,
        pickup: bool,
        locality: Option<bool>,
        request: Request,
    ) -> Result<Vec<u8>> {
        // This check uses only the authenticated connection and works with storage turned off.
        if !pickup && matches!(request, Request::Locality) {
            return Ok(serde_json::to_vec(
                &serde_json::json!({"sameMachine": locality}),
            )?);
        }
        let store = store.context("cloud disabled")?;
        if pickup {
            // No owner operations are available on connections created by a file token.
            let Request::Pickup { token } = request else {
                anyhow::bail!("file token required")
            };
            return store.get(shared_id(&token)?, true).await;
        }
        match request {
            Request::Stat => Ok(serde_json::to_vec(&store.stat().await?)?),
            Request::List { after } => Ok(serde_json::to_vec(&store.page(after).await?)?),
            Request::Get { id } => store.get(id, false).await,
            Request::Remove { id } => {
                store.remove(id).await?;
                Ok(Vec::new())
            }
            Request::Put {
                id,
                size,
                expected,
                shared,
            } => {
                ensure!(is_hex(&id, 64), "invalid id");
                let data = self.read(size).await?;
                store.put(id, data, expected, shared).await?;
                Ok(Vec::new())
            }
            Request::Pickup { .. } | Request::Locality => anyhow::bail!("request not allowed"),
        }
    }

    async fn serve(
        mut self,
        store: Option<Store>,
        pickup: bool,
        locality: Option<bool>,
    ) -> Result<()> {
        loop {
            let msg = self.next().await?;
            ensure!(
                msg.is_string && msg.data.len() <= 1024,
                "invalid cloud request"
            );
            let request = serde_json::from_slice(&msg.data)?;
            match self
                .dispatch(store.as_ref(), pickup, locality, request)
                .await
            {
                Ok(data) => self.send(data, pickup).await?,
                Err(e) => {
                    // Keep local file names and database diagnostics off the wire.
                    let error = match e.to_string().as_str() {
                        "object not found" => "object not found",
                        "write conflict" => "write conflict",
                        "not enough space" => "not enough space",
                        _ => {
                            warn!("Cloud request failed: {e}");
                            "cloud storage unavailable"
                        }
                    };
                    self.dc
                        .send_text(serde_json::json!({"error":error}).to_string())
                        .await?;
                    if pickup {
                        sleep(Duration::from_millis(250)).await;
                        return Ok(());
                    }
                }
            }
            if pickup {
                sleep(Duration::from_millis(30)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::CloudConfig;
    use crate::nostr_signal::is_payload_allowed_for_non_owner;
    use serde_json::{json, Value};
    use tempfile::tempdir;
    use webrtc::api::setting_engine::SettingEngine;

    #[test]
    fn guest_signals_only_allow_token_pickup() -> Result<()> {
        let mut msg = json!({"v":1,"type":"cloud-offer","sessionId":"id","sdp":"offer","ts":0});
        assert!(!is_payload_allowed_for_non_owner(&serde_json::from_value(
            msg.clone()
        )?));
        msg["type"] = "pickup-offer".into();
        assert!(serde_json::from_value::<SignalPayload>(msg.clone()).is_err());
        msg["token"] = "a".repeat(64).into();
        assert!(is_payload_allowed_for_non_owner(&serde_json::from_value(
            msg
        )?));
        Ok(())
    }

    async fn local_peer() -> Result<RTCPeerConnection> {
        let mut settings = SettingEngine::default();
        settings.set_include_loopback_candidate(true);
        Ok(APIBuilder::new()
            .with_setting_engine(settings)
            .build()
            .new_peer_connection(RTCConfiguration::default())
            .await?)
    }

    async fn header(rx: &mut mpsc::Receiver<DataChannelMessage>) -> Result<Value> {
        let msg = rx.recv().await.context("channel closed")?;
        ensure!(msg.is_string, "expected header");
        Ok(serde_json::from_slice(&msg.data)?)
    }

    #[tokio::test]
    async fn transfer_over_a_real_data_only_peer_connection() -> Result<()> {
        timeout(Duration::from_secs(20), async {
            let root = tempdir()?;
            let path = root.path().join("config.toml");
            let store = Store::new(&CloudConfig::default(), &path, &"c".repeat(64))?;
            let client = local_peer().await?;
            let server = local_peer().await?;
            let dc = client.create_data_channel(LABEL, None).await?;
            let (tx, mut rx) = mpsc::channel(16);
            dc.on_message(Box::new(move |msg| {
                let tx = tx.clone();
                Box::pin(async move {
                    let _ = tx.send(msg).await;
                })
            }));
            let mut complete = client.gathering_complete_promise().await;
            client
                .set_local_description(client.create_offer(None).await?)
                .await?;
            complete.recv().await;
            let (answer, mut ready) =
                answer_offer(&server, client.local_description().await.unwrap().sdp).await?;
            client
                .set_remote_description(RTCSessionDescription::answer(answer)?)
                .await?;
            let mut channel = ready.recv().await.context("missing data channel")?;
            let locality = crate::rtc::owner_is_local(&server).await;
            assert_eq!(locality, Some(true));
            let reply = channel
                .dispatch(None, false, locality, Request::Locality)
                .await?;
            assert_eq!(
                serde_json::from_slice::<Value>(&reply)?,
                json!({"sameMachine":true})
            );
            assert!(channel
                .dispatch(None, false, locality, Request::Stat)
                .await
                .is_err());
            for op in [
                Request::Locality,
                Request::Stat,
                Request::Get { id: "f".repeat(64) },
                Request::Remove { id: "f".repeat(64) },
                Request::List { after: "".into() },
                Request::Put {
                    id: "f".repeat(64),
                    size: 1,
                    expected: None,
                    shared: false,
                },
            ] {
                assert_eq!(
                    channel
                        .dispatch(Some(&store), true, None, op)
                        .await
                        .unwrap_err()
                        .to_string(),
                    "file token required"
                );
            }
            let worker = tokio::spawn(channel.serve(Some(store), false, locality));
            let id = "d".repeat(64);
            let bytes = vec![3; FRAME * 40 + 7];
            dc.send_text(json!({"op":"put","id":id,"size":bytes.len(),"expected":""}).to_string())
                .await?;
            assert_eq!(header(&mut rx).await?["ready"], true);
            for chunk in bytes.chunks(FRAME) {
                dc.send(&Bytes::copy_from_slice(chunk)).await?;
            }
            assert_eq!(header(&mut rx).await?["ok"], true);
            dc.send_text(json!({"op":"get","id":id}).to_string())
                .await?;
            assert_eq!(header(&mut rx).await?["size"], bytes.len());
            let mut got = Vec::new();
            while got.len() < bytes.len() {
                let msg = rx.recv().await.context("incomplete transfer")?;
                assert!(!msg.is_string);
                got.extend_from_slice(&msg.data);
            }
            assert_eq!(got, bytes);
            dc.send_text(json!({"op":"remove","id":id}).to_string())
                .await?;
            assert_eq!(header(&mut rx).await?["ok"], true);
            dc.send_text(json!({"op":"get","id":id}).to_string())
                .await?;
            assert_eq!(header(&mut rx).await?["error"], "object not found");
            client.close().await?;
            server.close().await?;
            worker.abort();
            Ok(())
        })
        .await?
    }
}
