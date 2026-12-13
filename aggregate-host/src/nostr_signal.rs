use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc, Mutex};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tracing::{debug, info, warn};

use crate::crypto::{
    generate_random_hex, nip44_conversation_key, nip44_decrypt, nip44_encrypt, sign_nostr_event,
    verify_nostr_event, NostrEvent,
};

pub const KIND_AGGREGATE_SIGNAL: u16 = 25058;
pub const AGGREGATE_SIGNAL_TAG: &str = "agnostr-aggregate-v1";
const MAX_SIGNAL_AGE_SEC: i64 = 120;
const SEEN_IDS_CAP: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfo {
    pub id: usize,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
    #[serde(rename = "isVirtual", default, skip_serializing_if = "Option::is_none")]
    pub is_virtual: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VirtualDisplaySpec {
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(rename = "hiDpi", default, skip_serializing_if = "Option::is_none")]
    pub hi_dpi: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IceCandidateWire {
    pub candidate: String,
    #[serde(rename = "sdpMid", skip_serializing_if = "Option::is_none")]
    pub sdp_mid: Option<String>,
    #[serde(rename = "sdpMLineIndex", skip_serializing_if = "Option::is_none")]
    pub sdp_mline_index: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum SignalPayload {
    #[serde(rename = "presence")]
    Presence {
        v: u8,
        #[serde(rename = "deviceId")]
        device_id: String,
        name: String,
        os: String,
        arch: String,
        version: String,
        displays: Vec<DisplayInfo>,
        capabilities: Vec<String>,
        busy: bool,
        #[serde(rename = "pairProof", skip_serializing_if = "Option::is_none")]
        pair_proof: Option<String>,
        ts: u64,
    },
    #[serde(rename = "ping-hosts")]
    PingHosts { v: u8, ts: u64 },
    #[serde(rename = "ssh-enroll", rename_all = "camelCase")]
    SshEnroll { v: u8, request_id: String, ts: u64 },
    #[serde(rename = "ssh-enrollment", rename_all = "camelCase")]
    SshEnrollment {
        v: u8,
        request_id: String,
        code: String,
        host_key: String,
        grant_id: Option<String>,
        ts: u64,
    },
    #[serde(rename = "ssh-manage", rename_all = "camelCase")]
    SshManage {
        v: u8,
        request_id: String,
        challenge: Option<String>,
        action: String,
        code: Option<String>,
        name: Option<String>,
        client: Option<String>,
        ts: u64,
    },
    #[serde(rename = "ssh-access", rename_all = "camelCase")]
    SshAccess {
        v: u8,
        request_id: String,
        challenge: String,
        fingerprint: String,
        clients: Vec<SshClient>,
        active: Option<String>,
        error: Option<String>,
        ts: u64,
    },
    #[serde(rename = "ssh-device-offer", rename_all = "camelCase")]
    SshOffer {
        v: u8,
        session_id: String,
        grant_id: String,
        relay: Option<String>,
        sdp: String,
        ts: u64,
    },
    #[serde(rename = "ssh-busy", rename_all = "camelCase")]
    SshBusy { v: u8, session_id: String, ts: u64 },
    #[serde(rename = "ssh-answer", rename_all = "camelCase")]
    SshAnswer {
        v: u8,
        session_id: String,
        relay_nonce: Option<String>,
        sdp: String,
        ts: u64,
    },
    #[serde(rename = "cloud-offer", rename_all = "camelCase")]
    CloudOffer {
        v: u8,
        session_id: String,
        sdp: String,
        ts: u64,
    },
    #[serde(rename = "pickup-offer", rename_all = "camelCase")]
    PickupOffer {
        v: u8,
        session_id: String,
        sdp: String,
        token: String,
        ts: u64,
    },
    #[serde(rename = "cloud-answer", rename_all = "camelCase")]
    CloudAnswer {
        v: u8,
        session_id: String,
        sdp: String,
        ts: u64,
    },
    #[serde(rename = "connect-offer")]
    ConnectOffer {
        v: u8,
        #[serde(rename = "sessionId")]
        session_id: String,
        sdp: String,
        #[serde(rename = "clientNonce")]
        client_nonce: String,
        #[serde(rename = "displayIndex", default)]
        display_index: usize,
        #[serde(rename = "maxFps", default = "default_fps")]
        max_fps: u32,
        #[serde(rename = "maxBitrateKbps", default = "default_bitrate_kbps")]
        max_bitrate_kbps: u32,
        #[serde(rename = "inviteId", default, skip_serializing_if = "Option::is_none")]
        invite_id: Option<String>,
        #[serde(rename = "inviteSecret", default, skip_serializing_if = "Option::is_none")]
        invite_secret: Option<String>,
        #[serde(
            rename = "createVirtualDisplay",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        create_virtual_display: Option<VirtualDisplaySpec>,
        ts: u64,
    },
    #[serde(rename = "connect-answer")]
    ConnectAnswer {
        v: u8,
        #[serde(rename = "sessionId")]
        session_id: String,
        sdp: String,
        #[serde(rename = "hostNonce")]
        host_nonce: String,
        #[serde(rename = "activeDisplay")]
        active_display: DisplayInfo,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        displays: Option<Vec<DisplayInfo>>,
        codec: String,
        ts: u64,
    },
    #[serde(rename = "ice")]
    Ice {
        v: u8,
        #[serde(rename = "sessionId")]
        session_id: String,
        candidates: Vec<IceCandidateWire>,
        ts: u64,
    },
    #[serde(rename = "disconnect")]
    Disconnect {
        v: u8,
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        ts: u64,
    },
    #[serde(rename = "update-host", rename_all = "camelCase")]
    UpdateHost {
        v: u8,
        request_id: String,
        target_version: String,
        ts: u64,
    },
    #[serde(rename = "update-status", rename_all = "camelCase")]
    UpdateStatus {
        v: u8,
        request_id: String,
        phase: String,
        current_version: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        target_version: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        ts: u64,
    },
    #[serde(rename = "create-guest-invite", rename_all = "camelCase")]
    CreateGuestInvite {
        v: u8,
        invite_id: String,
        secret_hash: String,
        expires_at: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        view_only: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        ts: u64,
    },
    #[serde(rename = "guest-invite-ack", rename_all = "camelCase")]
    GuestInviteAck {
        v: u8,
        invite_id: String,
        ok: bool,
        expires_at: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        ts: u64,
    },
    #[serde(rename = "revoke-guest-invite", rename_all = "camelCase")]
    RevokeGuestInvite {
        v: u8,
        invite_id: String,
        ts: u64,
    },
    #[serde(rename = "guest-invite-status", rename_all = "camelCase")]
    GuestInviteStatus {
        v: u8,
        invite_id: String,
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        guest_pubkey: Option<String>,
        ts: u64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SshClient {
    pub pubkey: String,
    pub name: String,
}

/// Verified & decrypted inbound signaling message together with its authenticated sender identity.
#[derive(Debug, Clone)]
pub struct InboundSignal {
    pub sender_pubkey: String,
    pub is_owner: bool,
    pub conversation_key: [u8; 32],
    pub payload: SignalPayload,
}

fn default_fps() -> u32 {
    30
}

fn default_bitrate_kbps() -> u32 {
    2500
}

pub fn now_unix_sec() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct SeenDeduper {
    set: HashSet<String>,
    order: VecDeque<String>,
}

impl SeenDeduper {
    fn new() -> Self {
        Self {
            set: HashSet::with_capacity(SEEN_IDS_CAP),
            order: VecDeque::with_capacity(SEEN_IDS_CAP),
        }
    }

    fn insert_if_new(&mut self, id: String) -> bool {
        if !self.set.insert(id.clone()) {
            return false;
        }
        self.order.push_back(id);
        while self.order.len() > SEEN_IDS_CAP {
            if let Some(old) = self.order.pop_front() {
                self.set.remove(&old);
            }
        }
        true
    }
}

#[derive(Clone)]
pub struct NostrSignalPool {
    owner_pubkey: String,
    host_secret_key: Arc<zeroize::Zeroizing<String>>,
    conversation_key: [u8; 32],
    outbound_tx: broadcast::Sender<String>,
}

impl NostrSignalPool {
    pub fn start(
        relays: Vec<String>,
        host_secret_key: String,
        host_pubkey: String,
        owner_pubkey: String,
        conversation_key: [u8; 32],
    ) -> (Self, mpsc::Receiver<InboundSignal>, tokio::task::JoinSet<()>) {
        let (outbound_tx, _) = broadcast::channel::<String>(256);
        let (inbound_tx, inbound_rx) = mpsc::channel::<InboundSignal>(128);
        let seen = Arc::new(Mutex::new(SeenDeduper::new()));

        let host_secret_key = Arc::new(zeroize::Zeroizing::new(host_secret_key));
        let mut workers = tokio::task::JoinSet::new();
        for url in relays {
            let sub_outbound = outbound_tx.subscribe();
            let inbound = inbound_tx.clone();
            let host_sk = host_secret_key.clone();
            let host_pk = host_pubkey.clone();
            let owner_pk = owner_pubkey.clone();
            let seen_ref = Arc::clone(&seen);
            workers.spawn(async move {
                relay_worker_loop(
                    url,
                    host_sk,
                    host_pk,
                    owner_pk,
                    conversation_key,
                    sub_outbound,
                    inbound,
                    seen_ref,
                )
                .await;
            });
        }

        (
            Self {
                owner_pubkey,
                host_secret_key,
                conversation_key,
                outbound_tx,
            },
            inbound_rx,
            workers,
        )
    }

    /// Publishes an encrypted signaling payload to the configured `owner_pubkey`.
    pub fn publish_payload(
        &self,
        payload: &SignalPayload,
        extra_tags: Vec<Vec<String>>,
    ) -> Result<()> {
        self.publish_payload_to(&self.owner_pubkey, payload, extra_tags)
    }

    /// Publishes a NIP-44 v2 encrypted signaling payload addressed to `target_pubkey`
    /// (either the owner or a verified single-use guest session peer).
    pub fn publish_payload_to(
        &self,
        target_pubkey: &str,
        payload: &SignalPayload,
        extra_tags: Vec<Vec<String>>,
    ) -> Result<()> {
        let conv_key = if target_pubkey.eq_ignore_ascii_case(&self.owner_pubkey) {
            self.conversation_key
        } else {
            nip44_conversation_key(&self.host_secret_key, target_pubkey)?
        };
        let target_clean = target_pubkey.trim().to_ascii_lowercase();
        let plaintext = serde_json::to_string(payload)?;
        let ciphertext = nip44_encrypt(&plaintext, &conv_key)?;
        let mut tags = vec![
            vec!["p".to_string(), target_clean],
            vec!["t".to_string(), AGGREGATE_SIGNAL_TAG.to_string()],
        ];
        tags.extend(extra_tags);
        let event = sign_nostr_event(
            &self.host_secret_key,
            KIND_AGGREGATE_SIGNAL,
            tags,
            ciphertext,
            now_unix_sec(),
        )?;
        let frame = serde_json::to_string(&json!(["EVENT", event]))?;
        let _ = self.outbound_tx.send(frame);
        Ok(())
    }
}

/// The host checks the desktop invite, file token or SSH device grant before opening a session.
pub(crate) fn is_payload_allowed_for_non_owner(payload: &SignalPayload) -> bool {
    matches!(
        payload,
        SignalPayload::ConnectOffer { .. }
            | SignalPayload::SshEnroll { .. }
            | SignalPayload::SshOffer { .. }
            | SignalPayload::PickupOffer { .. }
            | SignalPayload::Ice { .. }
            | SignalPayload::Disconnect { .. }
    )
}

#[allow(clippy::too_many_arguments)]
async fn relay_worker_loop(
    url: String,
    host_secret_key: Arc<zeroize::Zeroizing<String>>,
    host_pubkey: String,
    owner_pubkey: String,
    owner_conversation_key: [u8; 32],
    mut outbound_rx: broadcast::Receiver<String>,
    inbound_tx: mpsc::Sender<InboundSignal>,
    seen: Arc<Mutex<SeenDeduper>>,
) {
    let mut backoff_sec = 1u64;
    loop {
        match connect_async(&url).await {
            Ok((ws_stream, _)) => {
                info!(relay = %url, "Connected to signaling relay");
                backoff_sec = 1;
                let (mut sink, mut stream) = ws_stream.split();

                let sub_id = format!("agg-{}", generate_random_hex(6));
                let since = (now_unix_sec() - 60).max(0);
                // Subscribe to signaling addressed to this host (`#p` + `#t`) from both the
                // owner and authorized single-use guest invite peers (strictly verified below).
                let req = json!([
                    "REQ",
                    sub_id,
                    {
                        "kinds": [KIND_AGGREGATE_SIGNAL],
                        "#p": [host_pubkey],
                        "#t": [AGGREGATE_SIGNAL_TAG],
                        "since": since
                    }
                ]);
                if let Err(err) = sink.send(Message::Text(req.to_string())).await {
                    warn!(relay = %url, error = %err, "Failed to send REQ");
                    tokio::time::sleep(Duration::from_secs(backoff_sec)).await;
                    continue;
                }

                let mut ping_interval = tokio::time::interval(Duration::from_secs(30));
                ping_interval.tick().await;

                loop {
                    tokio::select! {
                        outbound = outbound_rx.recv() => {
                            match outbound {
                                Ok(frame) => {
                                    if let Err(err) = sink.send(Message::Text(frame)).await {
                                        warn!(relay = %url, error = %err, "Relay send error");
                                        break;
                                    }
                                }
                                Err(broadcast::error::RecvError::Lagged(n)) => {
                                    debug!(relay = %url, skipped = n, "Outbound broadcast lagged");
                                }
                                Err(broadcast::error::RecvError::Closed) => return,
                            }
                        }
                        _ = ping_interval.tick() => {
                            if let Err(err) = sink.send(Message::Ping(Vec::new())).await {
                                debug!(relay = %url, error = %err, "Relay ping failed");
                                break;
                            }
                        }
                        incoming = stream.next() => {
                            match incoming {
                                Some(Ok(Message::Text(text))) => {
                                    handle_relay_text(
                                        &url,
                                        &text,
                                        &host_secret_key,
                                        &host_pubkey,
                                        &owner_pubkey,
                                        &owner_conversation_key,
                                        &inbound_tx,
                                        &seen,
                                    ).await;
                                }
                                Some(Ok(Message::Ping(payload))) => {
                                    let _ = sink.send(Message::Pong(payload)).await;
                                }
                                Some(Ok(Message::Close(_))) | None => {
                                    debug!(relay = %url, "Relay connection closed");
                                    break;
                                }
                                Some(Err(err)) => {
                                    warn!(relay = %url, error = %err, "Relay read error");
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            Err(err) => {
                debug!(relay = %url, error = %err, "Unable to connect to relay");
            }
        }

        tokio::time::sleep(Duration::from_secs(backoff_sec)).await;
        backoff_sec = (backoff_sec * 2).min(15);
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_relay_text(
    relay_url: &str,
    text: &str,
    host_secret_key: &str,
    host_pubkey: &str,
    owner_pubkey: &str,
    owner_conversation_key: &[u8; 32],
    inbound_tx: &mpsc::Sender<InboundSignal>,
    seen: &Arc<Mutex<SeenDeduper>>,
) {
    let Ok(val) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let Some(arr) = val.as_array() else {
        return;
    };
    if arr.first().and_then(Value::as_str) != Some("EVENT") || arr.len() < 3 {
        return;
    }
    let Ok(ev) = serde_json::from_value::<NostrEvent>(arr[2].clone()) else {
        return;
    };
    if ev.kind != KIND_AGGREGATE_SIGNAL {
        return;
    }
    // Ignore our own published events echoed back by relays
    if ev.pubkey.eq_ignore_ascii_case(host_pubkey) {
        return;
    }
    // Ensure event is explicitly addressed to this host
    let addressed_to_host = ev.tags.iter().any(|t| {
        t.len() >= 2 && t[0] == "p" && t[1].eq_ignore_ascii_case(host_pubkey)
    });
    if !addressed_to_host {
        return;
    }
    if now_unix_sec().abs_diff(ev.created_at) > MAX_SIGNAL_AGE_SEC as u64 {
        debug!(relay = %relay_url, event_id = %ev.id, "Dropped stale signaling event");
        return;
    }
    if !verify_nostr_event(&ev) {
        warn!(relay = %relay_url, event_id = %ev.id, "Rejected signaling event with invalid Schnorr signature");
        return;
    }

    {
        let mut dedup = seen.lock().await;
        if !dedup.insert_if_new(ev.id.clone()) {
            return;
        }
    }

    let sender_pubkey = ev.pubkey.to_ascii_lowercase();
    let is_owner = sender_pubkey.eq_ignore_ascii_case(owner_pubkey);
    let conv_key = if is_owner {
        *owner_conversation_key
    } else {
        match nip44_conversation_key(host_secret_key, &sender_pubkey) {
            Ok(k) => k,
            Err(_) => {
                debug!(relay = %relay_url, sender = %sender_pubkey, "Failed to derive NIP-44 key for non-owner sender");
                return;
            }
        }
    };

    let Ok(plaintext) = nip44_decrypt(&ev.content, &conv_key) else {
        if is_owner {
            warn!(relay = %relay_url, event_id = %ev.id, "Failed to decrypt NIP-44 signaling payload");
        } else {
            debug!(relay = %relay_url, sender = %sender_pubkey, "Dropped undecryptable non-owner signaling event");
        }
        return;
    };
    match serde_json::from_str::<SignalPayload>(&plaintext) {
        Ok(payload) => {
            if matches!(
                payload,
                SignalPayload::SshEnroll { .. }
                    | SignalPayload::SshEnrollment { .. }
                    | SignalPayload::SshManage { .. }
                    | SignalPayload::SshAccess { .. }
                    | SignalPayload::SshOffer { .. }
                    | SignalPayload::SshBusy { .. }
                    | SignalPayload::SshAnswer { .. }
            ) && (!ev.tags.iter().any(|t| {
                t.first().is_some_and(|s| s == "t")
                    && t.get(1).is_some_and(|s| s == AGGREGATE_SIGNAL_TAG)
            }) || ev
                .tags
                .iter()
                .filter(|t| t.first().is_some_and(|s| s == "p"))
                .count()
                != 1)
            {
                return;
            }
            if !is_owner && !is_payload_allowed_for_non_owner(&payload) {
                warn!(
                    relay = %relay_url,
                    sender = %sender_pubkey,
                    "Rejected owner-only signaling command from non-owner pubkey"
                );
                return;
            }
            let _ = inbound_tx
                .send(InboundSignal {
                    sender_pubkey,
                    is_owner,
                    conversation_key: conv_key,
                    payload,
                })
                .await;
        }
        Err(err) => {
            debug!(relay = %relay_url, error = %err, "Ignoring unrecognized signaling payload");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ssh_management_accepts_owner_only_and_drops_replayed_event() {
        use crate::crypto::{generate_secret_key_hex, pubkey_hex_from_secret};
        let host_sk = generate_secret_key_hex();
        let owner_sk = generate_secret_key_hex();
        let guest_sk = generate_secret_key_hex();
        let host = pubkey_hex_from_secret(&host_sk).unwrap();
        let owner = pubkey_hex_from_secret(&owner_sk).unwrap();
        let owner_key = nip44_conversation_key(&host_sk, &owner).unwrap();
        let plaintext = serde_json::to_string(&SignalPayload::SshManage {
            v: 1,
            request_id: generate_random_hex(16),
            challenge: None,
            action: "list".into(),
            code: None,
            name: None,
            client: None,
            ts: now_unix_ms(),
        })
        .unwrap();
        let make_frame = |secret: &str| {
            let key = nip44_conversation_key(secret, &host).unwrap();
            let tags = vec![
                vec!["p".into(), host.clone()],
                vec!["t".into(), AGGREGATE_SIGNAL_TAG.into()],
            ];
            let content = nip44_encrypt(&plaintext, &key).unwrap();
            json!([
                "EVENT",
                "test",
                sign_nostr_event(secret, KIND_AGGREGATE_SIGNAL, tags, content, now_unix_sec())
                    .unwrap()
            ])
            .to_string()
        };
        let seen = Arc::new(Mutex::new(SeenDeduper::new()));
        let (tx, mut rx) = mpsc::channel(4);
        let guest_frame = make_frame(&guest_sk);
        handle_relay_text(
            "test",
            &guest_frame,
            &host_sk,
            &host,
            &owner,
            &owner_key,
            &tx,
            &seen,
        )
        .await;
        assert!(rx.try_recv().is_err());
        let owner_frame = make_frame(&owner_sk);
        handle_relay_text(
            "test",
            &owner_frame,
            &host_sk,
            &host,
            &owner,
            &owner_key,
            &tx,
            &seen,
        )
        .await;
        let signal = rx.try_recv().unwrap();
        assert!(signal.is_owner && matches!(signal.payload, SignalPayload::SshManage { .. }));
        handle_relay_text(
            "test",
            &owner_frame,
            &host_sk,
            &host,
            &owner,
            &owner_key,
            &tx,
            &seen,
        )
        .await;
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn update_host_and_update_status_wire_json_round_trip() {
        let inbound_json = r#"{"v":1,"type":"update-host","requestId":"req-abc123","targetVersion":"0.3.0","ts":1732840000000}"#;
        let parsed: SignalPayload =
            serde_json::from_str(inbound_json).expect("update-host JSON must deserialize");
        match parsed {
            SignalPayload::UpdateHost {
                v,
                request_id,
                target_version,
                ts,
            } => {
                assert_eq!(v, 1);
                assert_eq!(request_id, "req-abc123");
                assert_eq!(target_version, "0.3.0");
                assert_eq!(ts, 1732840000000);
            }
            other => panic!("Unexpected payload variant: {other:?}"),
        }

        let outbound = SignalPayload::UpdateStatus {
            v: 1,
            request_id: "req-abc123".to_string(),
            phase: "downloading".to_string(),
            current_version: "0.2.1".to_string(),
            target_version: Some("0.3.0".to_string()),
            message: Some("Downloading release archive…".to_string()),
            ts: 1732840000123,
        };
        let encoded = serde_json::to_value(&outbound).expect("update-status must serialize");
        assert_eq!(encoded["type"], "update-status");
        assert_eq!(encoded["v"], 1);
        assert_eq!(encoded["requestId"], "req-abc123");
        assert_eq!(encoded["phase"], "downloading");
        assert_eq!(encoded["currentVersion"], "0.2.1");
        assert_eq!(encoded["targetVersion"], "0.3.0");
        assert_eq!(encoded["message"], "Downloading release archive…");
        assert_eq!(encoded["ts"], 1732840000123u64);

        let minimal = SignalPayload::UpdateStatus {
            v: 1,
            request_id: "req-min".to_string(),
            phase: "checking".to_string(),
            current_version: "0.2.1".to_string(),
            target_version: None,
            message: None,
            ts: 1732840000456,
        };
        let min_val = serde_json::to_value(&minimal).unwrap();
        assert!(min_val.get("targetVersion").is_none());
        assert!(min_val.get("message").is_none());
    }

    #[test]
    fn guest_invite_wire_json_round_trip_and_non_owner_guard() {
        let create_json = r#"{"v":1,"type":"create-guest-invite","inviteId":"abcdef0123456789","secretHash":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","expiresAt":1800000000000,"viewOnly":true,"label":"Support","ts":1732840000000}"#;
        let create_parsed: SignalPayload = serde_json::from_str(create_json).unwrap();
        assert!(!is_payload_allowed_for_non_owner(&create_parsed));
        match create_parsed {
            SignalPayload::CreateGuestInvite {
                invite_id,
                secret_hash,
                expires_at,
                view_only,
                label,
                ..
            } => {
                assert_eq!(invite_id, "abcdef0123456789");
                assert_eq!(secret_hash.len(), 64);
                assert_eq!(expires_at, 1800000000000);
                assert_eq!(view_only, Some(true));
                assert_eq!(label.as_deref(), Some("Support"));
            }
            other => panic!("Unexpected variant: {other:?}"),
        }

        let ack = SignalPayload::GuestInviteAck {
            v: 1,
            invite_id: "abcdef0123456789".to_string(),
            ok: true,
            expires_at: 1800000000000,
            error: None,
            ts: 1732840000001,
        };
        let ack_val = serde_json::to_value(&ack).unwrap();
        assert_eq!(ack_val["type"], "guest-invite-ack");
        assert_eq!(ack_val["inviteId"], "abcdef0123456789");
        assert_eq!(ack_val["ok"], true);
        assert!(ack_val.get("error").is_none());

        let status = SignalPayload::GuestInviteStatus {
            v: 1,
            invite_id: "abcdef0123456789".to_string(),
            status: "claimed".to_string(),
            session_id: Some("sess-1".to_string()),
            guest_pubkey: Some("a".repeat(64)),
            ts: 1732840000002,
        };
        let status_val = serde_json::to_value(&status).unwrap();
        assert_eq!(status_val["type"], "guest-invite-status");
        assert_eq!(status_val["inviteId"], "abcdef0123456789");
        assert_eq!(status_val["status"], "claimed");
        assert_eq!(status_val["sessionId"], "sess-1");

        let offer_json = r#"{"v":1,"type":"connect-offer","sessionId":"s1","sdp":"v=0","clientNonce":"abcd","inviteId":"abcdef0123456789","inviteSecret":"deadbeef","ts":1732840000003}"#;
        let offer_parsed: SignalPayload = serde_json::from_str(offer_json).unwrap();
        assert!(is_payload_allowed_for_non_owner(&offer_parsed));
        match offer_parsed {
            SignalPayload::ConnectOffer {
                invite_id,
                invite_secret,
                ..
            } => {
                assert_eq!(invite_id.as_deref(), Some("abcdef0123456789"));
                assert_eq!(invite_secret.as_deref(), Some("deadbeef"));
            }
            other => panic!("Unexpected variant: {other:?}"),
        }

        assert!(!is_payload_allowed_for_non_owner(&SignalPayload::PingHosts { v: 1, ts: 0 }));
        assert!(!is_payload_allowed_for_non_owner(&SignalPayload::RevokeGuestInvite {
            v: 1,
            invite_id: "id".to_string(),
            ts: 0,
        }));

        let vdisp_offer_json = r#"{"v":1,"type":"connect-offer","sessionId":"s2","sdp":"v=0","clientNonce":"abcd","createVirtualDisplay":{"width":1920,"height":1200,"name":"Tablet 2nd","hiDpi":true},"ts":1732840000010}"#;
        let vdisp_offer: SignalPayload = serde_json::from_str(vdisp_offer_json).unwrap();
        match vdisp_offer {
            SignalPayload::ConnectOffer {
                create_virtual_display,
                ..
            } => {
                let spec = create_virtual_display.expect("createVirtualDisplay should parse");
                assert_eq!(spec.width, 1920);
                assert_eq!(spec.height, 1200);
                assert_eq!(spec.name.as_deref(), Some("Tablet 2nd"));
                assert_eq!(spec.hi_dpi, Some(true));
            }
            other => panic!("Unexpected variant: {other:?}"),
        }
    }
}
