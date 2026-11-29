use anyhow::{anyhow, Result};
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use bytes::Bytes;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{watch, Mutex};
use tracing::{debug, info, warn};
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_H264};
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice::candidate::{CandidatePairState, CandidateType};
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_candidate_type::RTCIceCandidateType;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::stats::{ICECandidatePairStats, ICECandidateStats, StatsReportType};
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

use crate::capture::{
    capture_display_rgba, encode_frame_jpeg, list_displays, max_width_for_bitrate,
};
#[cfg(feature = "h264")]
use crate::capture::H264VideoEncoder;
use crate::crypto::{
    generate_random_hex, SessionCipher, DIR_HOST_TO_OWNER, DIR_OWNER_TO_HOST,
};
use crate::input::{ControlMsg, InputController};
use crate::nostr_signal::{
    now_unix_ms, IceCandidateWire, NostrSignalPool, SignalPayload,
};

pub struct ActiveRtcSession {
    pub session_id: String,
    peer_connection: Arc<RTCPeerConnection>,
    input: InputController,
    shutdown_tx: watch::Sender<bool>,
    alive: Arc<AtomicBool>,
}

pub struct OfferParams {
    pub session_id: String,
    pub offer_sdp: String,
    pub client_nonce: String,
    pub display_index: usize,
    pub max_fps: u32,
    pub max_bitrate_kbps: u32,
    pub conversation_key: [u8; 32],
    pub ice_servers: Vec<String>,
    pub signal_pool: NostrSignalPool,
}

impl ActiveRtcSession {
    pub async fn accept_offer(params: OfferParams) -> Result<Self> {
        let displays = list_displays();
        let initial_idx = params.display_index.min(displays.len().saturating_sub(1));
        let initial_bounds = displays[initial_idx].clone();

        let host_nonce = generate_random_hex(16);
        let cipher = Arc::new(SessionCipher::derive(
            &params.conversation_key,
            &params.session_id,
            &params.client_nonce,
            &host_nonce,
        )?);

        let mut media_engine = MediaEngine::default();
        media_engine.register_default_codecs()?;
        let mut registry = Registry::new();
        registry = register_default_interceptors(registry, &mut media_engine)?;
        let api = APIBuilder::new()
            .with_media_engine(media_engine)
            .with_interceptor_registry(registry)
            .build();

        let ice_servers = if params.ice_servers.is_empty() {
            vec![RTCIceServer {
                urls: vec!["stun:stun.l.google.com:19302".to_string()],
                ..Default::default()
            }]
        } else {
            vec![RTCIceServer {
                urls: params.ice_servers,
                ..Default::default()
            }]
        };

        let pc = Arc::new(
            api.new_peer_connection(RTCConfiguration {
                ice_servers,
                ..Default::default()
            })
            .await?,
        );

        let offer_supports_h264 = cfg!(feature = "h264")
            && params.offer_sdp.to_ascii_lowercase().contains("h264");

        let video_track: Option<Arc<TrackLocalStaticSample>> = if offer_supports_h264 {
            let track = Arc::new(TrackLocalStaticSample::new(
                RTCRtpCodecCapability {
                    mime_type: MIME_TYPE_H264.to_owned(),
                    clock_rate: 90_000,
                    sdp_fmtp_line:
                        "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"
                            .to_owned(),
                    ..Default::default()
                },
                "aggregate-video".to_owned(),
                "aggregate-stream".to_owned(),
            ));
            pc.add_track(Arc::clone(&track) as Arc<dyn TrackLocal + Send + Sync>)
                .await?;
            Some(track)
        } else {
            None
        };

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let alive = Arc::new(AtomicBool::new(true));
        let active_display = Arc::new(AtomicUsize::new(initial_idx));
        let max_fps = Arc::new(AtomicU32::new(params.max_fps.clamp(5, 60)));
        let max_bitrate_kbps = Arc::new(AtomicU32::new(params.max_bitrate_kbps.clamp(300, 12_000)));
        let force_keyframe = Arc::new(AtomicBool::new(true));
        let control_dc: Arc<Mutex<Option<Arc<RTCDataChannel>>>> = Arc::new(Mutex::new(None));
        let tx_seq = Arc::new(AtomicU64::new(1));
        let input = InputController::spawn(initial_bounds.clone());
        let local_host_ips: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));

        // Forward locally gathered ICE candidates over NIP-44 Nostr signaling
        {
            let sig_pool = params.signal_pool.clone();
            let sid = params.session_id.clone();
            let local_ips_ref = Arc::clone(&local_host_ips);
            pc.on_ice_candidate(Box::new(move |cand| {
                let sig_pool = sig_pool.clone();
                let sid = sid.clone();
                let local_ips_ref = Arc::clone(&local_ips_ref);
                Box::pin(async move {
                    let Some(c) = cand else { return };
                    if c.typ == RTCIceCandidateType::Host {
                        let ip = normalize_ip_addr(&c.address);
                        if !is_unspecified_ip(&ip) {
                            local_ips_ref.lock().await.insert(ip);
                        }
                    } else if !c.related_address.is_empty() {
                        let ip = normalize_ip_addr(&c.related_address);
                        if !is_unspecified_ip(&ip) {
                            local_ips_ref.lock().await.insert(ip);
                        }
                    }
                    let Ok(init) = c.to_json() else { return };
                    if init.candidate.trim().is_empty() {
                        return;
                    }
                    let payload = SignalPayload::Ice {
                        v: 1,
                        session_id: sid,
                        candidates: vec![IceCandidateWire {
                            candidate: init.candidate,
                            sdp_mid: init.sdp_mid,
                            sdp_mline_index: init.sdp_mline_index,
                        }],
                        ts: now_unix_ms(),
                    };
                    if let Err(err) = sig_pool.publish_payload(&payload, vec![]) {
                        debug!(error = %err, "Failed to publish host ICE candidate");
                    }
                })
            }));
        }

        // Monitor peer connection lifecycle & reject same-machine self-connections
        {
            let alive_ref = Arc::clone(&alive);
            let shutdown = shutdown_tx.clone();
            let sid = params.session_id.clone();
            let sig_pool = params.signal_pool.clone();
            let local_ips_ref = Arc::clone(&local_host_ips);
            let input_ref = input.clone();
            let pc_weak = Arc::downgrade(&pc);
            pc.on_peer_connection_state_change(Box::new(move |state| {
                let alive_ref = Arc::clone(&alive_ref);
                let shutdown = shutdown.clone();
                let sid = sid.clone();
                let sig_pool = sig_pool.clone();
                let local_ips_ref = Arc::clone(&local_ips_ref);
                let input_ref = input_ref.clone();
                let pc_weak = pc_weak.clone();
                Box::pin(async move {
                    info!(session_id = %sid, state = ?state, "WebRTC peer connection state changed");
                    if state == RTCPeerConnectionState::Connected {
                        let allow_self = std::env::var("AGGREGATE_ALLOW_SELF_CONNECT")
                            .ok()
                            .as_deref()
                            == Some("1");
                        if !allow_self {
                            // Spawn off the callback so inspecting stats / closing pc
                            // never re-enters on_peer_connection_state_change_handler's mutex.
                            tokio::spawn(async move {
                                let Some(pc_ref) = pc_weak.upgrade() else {
                                    return;
                                };
                                if let Some((local_addr, remote_addr)) =
                                    detect_same_machine_connection(&pc_ref, &local_ips_ref).await
                                {
                                    warn!(
                                        session_id = %sid,
                                        local = %local_addr,
                                        remote = %remote_addr,
                                        "Rejected self-connection from the same machine"
                                    );
                                    let disconnect = SignalPayload::Disconnect {
                                        v: 1,
                                        session_id: sid.clone(),
                                        reason: Some("self-connect".to_string()),
                                        ts: now_unix_ms(),
                                    };
                                    if let Err(err) = sig_pool.publish_payload(&disconnect, vec![]) {
                                        debug!(error = %err, "Failed to publish self-connect disconnect signal");
                                    }
                                    alive_ref.store(false, Ordering::SeqCst);
                                    let _ = shutdown.send(true);
                                    input_ref.shutdown();
                                    let _ = pc_ref.close().await;
                                }
                            });
                        }
                    } else if matches!(
                        state,
                        RTCPeerConnectionState::Failed
                            | RTCPeerConnectionState::Disconnected
                            | RTCPeerConnectionState::Closed
                    ) {
                        alive_ref.store(false, Ordering::SeqCst);
                        let _ = shutdown.send(true);
                    }
                })
            }));
        }

        // Handle encrypted DataChannels (`aggregate-control` + `aggregate-pointer`)
        {
            let cipher_dc = Arc::clone(&cipher);
            let input_dc = input.clone();
            let display_ref = Arc::clone(&active_display);
            let fps_ref = Arc::clone(&max_fps);
            let bitrate_ref = Arc::clone(&max_bitrate_kbps);
            let kf_ref = Arc::clone(&force_keyframe);
            let control_slot = Arc::clone(&control_dc);
            let tx_seq_ref = Arc::clone(&tx_seq);

            pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
                let label = dc.label().to_string();
                let cipher_msg = Arc::clone(&cipher_dc);
                let input_msg = input_dc.clone();
                let display_msg = Arc::clone(&display_ref);
                let fps_msg = Arc::clone(&fps_ref);
                let bitrate_msg = Arc::clone(&bitrate_ref);
                let kf_msg = Arc::clone(&kf_ref);
                let control_slot_inner = Arc::clone(&control_slot);
                let tx_seq_msg = Arc::clone(&tx_seq_ref);

                Box::pin(async move {
                    if label != "aggregate-control" && label != "aggregate-pointer" {
                        debug!(label = %label, "Ignoring unknown DataChannel label");
                        return;
                    }
                    let is_control = label == "aggregate-control";
                    if is_control {
                        let mut slot = control_slot_inner.lock().await;
                        *slot = Some(Arc::clone(&dc));
                    }

                    let last_seq = Arc::new(AtomicU64::new(0));
                    let dc_reply = Arc::clone(&dc);

                    dc.on_message(Box::new(move |msg: DataChannelMessage| {
                        let cipher_in = Arc::clone(&cipher_msg);
                        let input_in = input_msg.clone();
                        let display_in = Arc::clone(&display_msg);
                        let fps_in = Arc::clone(&fps_msg);
                        let bitrate_in = Arc::clone(&bitrate_msg);
                        let kf_in = Arc::clone(&kf_msg);
                        let last_seq_in = Arc::clone(&last_seq);
                        let dc_out = Arc::clone(&dc_reply);
                        let tx_seq_in = Arc::clone(&tx_seq_msg);

                        Box::pin(async move {
                            let Ok((seq, plain)) =
                                cipher_in.decrypt_packet(DIR_OWNER_TO_HOST, &msg.data)
                            else {
                                warn!("Dropped invalid or unauthenticated DataChannel packet");
                                return;
                            };

                            // Enforce monotonic sequence counter (replay protection)
                            let prev = last_seq_in.load(Ordering::Relaxed);
                            if seq <= prev {
                                debug!(seq, prev, "Dropped replayed or stale DataChannel packet");
                                return;
                            }
                            last_seq_in.store(seq, Ordering::Relaxed);

                            let Ok(ctrl) = serde_json::from_slice::<ControlMsg>(&plain) else {
                                debug!("Dropped malformed DataChannel JSON message");
                                return;
                            };

                            match ctrl {
                                ControlMsg::Ping { ts } => {
                                    if is_control {
                                        let pong = ControlMsg::Pong { ts };
                                        if let Ok(bytes) = serde_json::to_vec(&pong) {
                                            let next_seq =
                                                tx_seq_in.fetch_add(1, Ordering::SeqCst);
                                            if let Ok(pkt) = cipher_in.encrypt_packet(
                                                DIR_HOST_TO_OWNER,
                                                next_seq,
                                                &bytes,
                                            ) {
                                                let _ = dc_out.send(&Bytes::from(pkt)).await;
                                            }
                                        }
                                    }
                                }
                                ControlMsg::Ds { index } => {
                                    let all = list_displays();
                                    let clamped = index.min(all.len().saturating_sub(1));
                                    display_in.store(clamped, Ordering::SeqCst);
                                    if let Some(b) = all.get(clamped) {
                                        input_in.update_display(b.clone());
                                    }
                                    kf_in.store(true, Ordering::SeqCst);
                                }
                                ControlMsg::Q { fps, bitrate_kbps } => {
                                    fps_in.store(fps.clamp(5, 60), Ordering::SeqCst);
                                    bitrate_in
                                        .store(bitrate_kbps.clamp(300, 12_000), Ordering::SeqCst);
                                    kf_in.store(true, Ordering::SeqCst);
                                }
                                other => {
                                    input_in.inject(other);
                                }
                            }
                        })
                    }));
                })
            }));
        }

        // Complete SDP offer/answer exchange
        let offer = RTCSessionDescription::offer(params.offer_sdp)
            .map_err(|e| anyhow!("Invalid viewer SDP offer: {e}"))?;
        pc.set_remote_description(offer).await?;

        let answer = pc.create_answer(None).await?;
        let answer_sdp = answer.sdp.clone();
        pc.set_local_description(answer).await?;

        let negotiated_codec = if video_track.is_some() {
            "h264".to_string()
        } else {
            "jpeg-dc".to_string()
        };

        let answer_payload = SignalPayload::ConnectAnswer {
            v: 1,
            session_id: params.session_id.clone(),
            sdp: answer_sdp,
            host_nonce,
            active_display: initial_bounds.info,
            codec: negotiated_codec,
            ts: now_unix_ms(),
        };
        params.signal_pool.publish_payload(&answer_payload, vec![])?;

        // Launch live screen capture & streaming loop
        tokio::spawn(capture_stream_loop(CaptureLoopArgs {
            session_id: params.session_id.clone(),
            video_track,
            control_dc,
            cipher,
            tx_seq,
            active_display,
            max_fps,
            max_bitrate_kbps,
            force_keyframe,
            shutdown_rx,
        }));

        Ok(Self {
            session_id: params.session_id,
            peer_connection: pc,
            input,
            shutdown_tx,
            alive,
        })
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    pub async fn add_ice_candidates(&self, candidates: Vec<IceCandidateWire>) {
        for cand in candidates {
            if cand.candidate.trim().is_empty() {
                continue;
            }
            let init = RTCIceCandidateInit {
                candidate: cand.candidate,
                sdp_mid: cand.sdp_mid,
                sdp_mline_index: cand.sdp_mline_index,
                username_fragment: None,
            };
            if let Err(err) = self.peer_connection.add_ice_candidate(init).await {
                debug!(error = %err, "Failed to apply viewer ICE candidate");
            }
        }
    }

    pub async fn close(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let _ = self.shutdown_tx.send(true);
        self.input.shutdown();
        let _ = self.peer_connection.close().await;
    }
}

struct CaptureLoopArgs {
    session_id: String,
    video_track: Option<Arc<TrackLocalStaticSample>>,
    control_dc: Arc<Mutex<Option<Arc<RTCDataChannel>>>>,
    cipher: Arc<SessionCipher>,
    tx_seq: Arc<AtomicU64>,
    active_display: Arc<AtomicUsize>,
    max_fps: Arc<AtomicU32>,
    max_bitrate_kbps: Arc<AtomicU32>,
    force_keyframe: Arc<AtomicBool>,
    shutdown_rx: watch::Receiver<bool>,
}

async fn capture_stream_loop(mut args: CaptureLoopArgs) {
    #[cfg(feature = "h264")]
    let mut h264_encoder: Option<H264VideoEncoder> = None;
    let mut h264_disabled = args.video_track.is_none();
    let mut consecutive_capture_errors = 0u32;

    loop {
        if *args.shutdown_rx.borrow() {
            break;
        }
        let loop_start = Instant::now();
        let fps = args.max_fps.load(Ordering::Relaxed).clamp(5, 60);
        let bitrate_kbps = args.max_bitrate_kbps.load(Ordering::Relaxed).clamp(300, 12_000);
        let display_idx = args.active_display.load(Ordering::Relaxed);
        let max_w = if h264_disabled {
            max_width_for_bitrate(bitrate_kbps).min(1280)
        } else {
            max_width_for_bitrate(bitrate_kbps)
        };

        let capture_res =
            tokio::task::spawn_blocking(move || capture_display_rgba(display_idx, max_w)).await;

        let frame = match capture_res {
            Ok(Ok(f)) => {
                consecutive_capture_errors = 0;
                f
            }
            Ok(Err(err)) => {
                consecutive_capture_errors = consecutive_capture_errors.saturating_add(1);
                if consecutive_capture_errors == 1 || consecutive_capture_errors % 20 == 0 {
                    warn!(session_id = %args.session_id, error = %err, "Screen capture unavailable");
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(500)) => continue,
                    _ = args.shutdown_rx.changed() => break,
                }
            }
            Err(_) => break,
        };

        let frame_duration = Duration::from_millis((1000 / fps.max(1)) as u64);

        #[cfg(feature = "h264")]
        if !h264_disabled {
            if let Some(ref track) = args.video_track {
                let enc_res: Result<Vec<u8>> = (|| {
                    if let Some(ref mut enc) = h264_encoder {
                        enc.reconfigure_if_needed(frame.width, frame.height, bitrate_kbps, fps)?;
                    } else {
                        h264_encoder = Some(H264VideoEncoder::new(
                            frame.width,
                            frame.height,
                            bitrate_kbps,
                            fps,
                        )?);
                    }
                    let enc = h264_encoder.as_mut().unwrap();
                    if args.force_keyframe.swap(false, Ordering::SeqCst) {
                        enc.force_keyframe();
                    }
                    enc.encode_rgba(&frame)
                })();

                match enc_res {
                    Ok(nal_bytes) if !nal_bytes.is_empty() => {
                        let sample = Sample {
                            data: Bytes::from(nal_bytes),
                            duration: frame_duration,
                            ..Default::default()
                        };
                        if let Err(err) = track.write_sample(&sample).await {
                            debug!(error = %err, "H.264 RTP write_sample failed");
                        }
                    }
                    Ok(_) => {}
                    Err(err) => {
                        warn!(error = %err, "H.264 encoder failed, falling back to E2EE JPEG DataChannel");
                        h264_disabled = true;
                    }
                }
            }
        }

        if h264_disabled {
            let dc_opt = args.control_dc.lock().await.clone();
            if let Some(dc) = dc_opt {
                if dc.ready_state()
                    == webrtc::data_channel::data_channel_state::RTCDataChannelState::Open
                {
                    let quality = if bitrate_kbps <= 1_000 { 55 } else { 70 };
                    let jpeg_res = tokio::task::spawn_blocking(move || {
                        let bytes = encode_frame_jpeg(&frame, quality)?;
                        Ok::<(u32, u32, Vec<u8>), anyhow::Error>((frame.width, frame.height, bytes))
                    })
                    .await;

                    if let Ok(Ok((w, h, jpeg_bytes))) = jpeg_res {
                        // Keep fallback frames comfortably under SCTP message limits
                        if jpeg_bytes.len() <= 180_000 {
                            let msg = ControlMsg::Frame {
                                w,
                                h,
                                mime: "image/jpeg".to_string(),
                                b64: BASE64_STD.encode(&jpeg_bytes),
                                ts: now_unix_ms(),
                            };
                            if let Ok(plain) = serde_json::to_vec(&msg) {
                                let seq = args.tx_seq.fetch_add(1, Ordering::SeqCst);
                                if let Ok(pkt) = args.cipher.encrypt_packet(
                                    DIR_HOST_TO_OWNER,
                                    seq,
                                    &plain,
                                ) {
                                    let _ = dc.send(&Bytes::from(pkt)).await;
                                }
                            }
                        }
                    }
                }
            }
        }

        let target_interval = if h264_disabled {
            Duration::from_millis((1000 / fps.min(12).max(4)) as u64)
        } else {
            frame_duration
        };
        if let Some(remaining) = target_interval.checked_sub(loop_start.elapsed()) {
            tokio::select! {
                _ = tokio::time::sleep(remaining) => {},
                _ = args.shutdown_rx.changed() => break,
            }
        }
    }

    debug!(session_id = %args.session_id, "Capture stream loop terminated");
}

fn normalize_ip_addr(raw: &str) -> String {
    let trimmed = raw.trim();
    let unbracketed = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    let without_zone = unbracketed.split('%').next().unwrap_or(unbracketed);
    let lower = without_zone.to_ascii_lowercase();
    lower
        .strip_prefix("::ffff:")
        .map(str::to_string)
        .unwrap_or(lower)
}

fn is_unspecified_ip(ip: &str) -> bool {
    ip.is_empty() || ip == "0.0.0.0" || ip == "::"
}

fn is_loopback_ip(ip: &str) -> bool {
    ip == "127.0.0.1" || ip == "::1" || ip.starts_with("127.") || ip == "localhost"
}

/// Returns true when the selected WebRTC ICE candidate pair terminates on the same machine.
pub(crate) fn is_same_machine_ice_pair(
    local_addr: &str,
    remote_addr: &str,
    local_ips: &HashSet<String>,
) -> bool {
    let remote = normalize_ip_addr(remote_addr);
    if is_unspecified_ip(&remote) {
        return false;
    }
    if is_loopback_ip(&remote) {
        return true;
    }
    let local = normalize_ip_addr(local_addr);
    if !is_unspecified_ip(&local) && local == remote {
        return true;
    }
    local_ips.iter().any(|ip| {
        let norm = normalize_ip_addr(ip);
        !is_unspecified_ip(&norm) && norm == remote
    })
}

/// Parses `RTCIceCandidatePair::fmt::Display` (`"(local) <proto> <typ> <ip>:<port>... <-> (remote) ..."`).
fn parse_ice_pair_display(display: &str) -> Option<(String, String, String, String)> {
    let (local_raw, remote_raw) = display.split_once(" <-> ")?;
    let parse_side = |raw: &str, prefix: &str| -> Option<(String, String)> {
        let rest = raw.trim().strip_prefix(prefix)?.trim();
        let mut parts = rest.split_whitespace();
        let _proto = parts.next()?;
        let typ = parts.next()?.to_ascii_lowercase();
        let addr_port = parts.next()?;
        // For host/prflx candidates, related_address is empty so rsplit_once(':') yields the exact IP.
        let (addr, _) = addr_port.rsplit_once(':')?;
        Some((typ, addr.to_string()))
    };
    let (local_typ, local_addr) = parse_side(local_raw, "(local)")?;
    let (remote_typ, remote_addr) = parse_side(remote_raw, "(remote)")?;
    Some((local_typ, local_addr, remote_typ, remote_addr))
}

async fn detect_same_machine_connection(
    pc: &RTCPeerConnection,
    local_host_ips: &Mutex<HashSet<String>>,
) -> Option<(String, String)> {
    let mut local_ips = local_host_ips.lock().await.clone();

    let stats = pc.get_stats().await;
    let mut local_cands: HashMap<&str, &ICECandidateStats> = HashMap::new();
    let mut remote_cands: HashMap<&str, &ICECandidateStats> = HashMap::new();
    let mut pairs: Vec<&ICECandidatePairStats> = Vec::new();

    for report in stats.reports.values() {
        match report {
            StatsReportType::LocalCandidate(cand) => {
                if cand.candidate_type == CandidateType::Host {
                    let ip = normalize_ip_addr(&cand.ip);
                    if !is_unspecified_ip(&ip) {
                        local_ips.insert(ip);
                    }
                }
                local_cands.insert(cand.id.as_str(), cand);
            }
            StatsReportType::RemoteCandidate(cand) => {
                remote_cands.insert(cand.id.as_str(), cand);
            }
            StatsReportType::CandidatePair(pair) => {
                pairs.push(pair);
            }
            _ => {}
        }
    }

    let selected_pair = pairs
        .iter()
        .copied()
        .find(|p| p.nominated && p.state == CandidatePairState::Succeeded)
        .or_else(|| pairs.iter().copied().find(|p| p.nominated))
        .or_else(|| {
            pairs
                .iter()
                .copied()
                .find(|p| p.state == CandidatePairState::Succeeded)
        });

    if let Some(pair) = selected_pair {
        if let (Some(local_cand), Some(remote_cand)) = (
            local_cands.get(pair.local_candidate_id.as_str()),
            remote_cands.get(pair.remote_candidate_id.as_str()),
        ) {
            if local_cand.candidate_type != CandidateType::Relay
                && remote_cand.candidate_type != CandidateType::Relay
            {
                // Avoid NAT-hairpinning false positives (two different LAN devices behind the
                // same router sharing a public srflx IP) by only equating local_addr when local
                // is a host interface candidate.
                let local_for_cmp = if local_cand.candidate_type == CandidateType::Host {
                    local_cand.ip.as_str()
                } else {
                    ""
                };
                if is_same_machine_ice_pair(local_for_cmp, &remote_cand.ip, &local_ips) {
                    return Some((local_cand.ip.clone(), remote_cand.ip.clone()));
                }
            }
            return None;
        }
    }

    if let Some(pair) = pc
        .sctp()
        .transport()
        .ice_transport()
        .get_selected_candidate_pair()
        .await
    {
        if let Some((local_typ, local_addr, remote_typ, remote_addr)) =
            parse_ice_pair_display(&pair.to_string())
        {
            if local_typ != "relay" && remote_typ != "relay" {
                let local_for_cmp = if local_typ == "host" {
                    local_addr.as_str()
                } else {
                    ""
                };
                if is_same_machine_ice_pair(local_for_cmp, &remote_addr, &local_ips) {
                    return Some((local_addr, remote_addr));
                }
            }
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_machine_detects_loopback_ipv4_and_ipv6() {
        let local_ips = HashSet::new();
        assert!(is_same_machine_ice_pair("192.168.1.175", "127.0.0.1", &local_ips));
        assert!(is_same_machine_ice_pair("192.168.1.175", "127.0.1.1", &local_ips));
        assert!(is_same_machine_ice_pair("", "::1", &local_ips));
        assert!(is_same_machine_ice_pair("", "[::1]", &local_ips));
        assert!(is_same_machine_ice_pair("", "::ffff:127.0.0.1", &local_ips));
    }

    #[test]
    fn same_machine_detects_matching_lan_ip() {
        let local_ips = HashSet::new();
        assert!(is_same_machine_ice_pair(
            "192.168.1.175",
            "192.168.1.175",
            &local_ips
        ));
        assert!(is_same_machine_ice_pair(
            "[FE80::1234%en0]",
            "fe80::1234",
            &local_ips
        ));
    }

    #[test]
    fn same_machine_detects_secondary_nic_ip_in_local_ips() {
        let mut local_ips = HashSet::new();
        local_ips.insert("192.168.1.175".to_string());
        local_ips.insert("10.0.0.42".to_string());
        assert!(is_same_machine_ice_pair(
            "192.168.1.175",
            "10.0.0.42",
            &local_ips
        ));
    }

    #[test]
    fn distinct_peer_lan_ip_and_empty_addrs_are_allowed() {
        let mut local_ips = HashSet::new();
        local_ips.insert("192.168.1.175".to_string());
        local_ips.insert("10.0.0.42".to_string());
        assert!(!is_same_machine_ice_pair(
            "192.168.1.175",
            "192.168.1.42",
            &local_ips
        ));
        assert!(!is_same_machine_ice_pair("", "", &local_ips));
        assert!(!is_same_machine_ice_pair("0.0.0.0", "0.0.0.0", &local_ips));
    }

    #[test]
    fn parses_ice_candidate_pair_display_strings() {
        let sample = "(local) udp host 192.168.1.175:51234 <-> (remote) udp prflx 192.168.1.175:54321";
        let parsed = parse_ice_pair_display(sample).expect("pair display should parse");
        assert_eq!(parsed.0, "host");
        assert_eq!(parsed.1, "192.168.1.175");
        assert_eq!(parsed.2, "prflx");
        assert_eq!(parsed.3, "192.168.1.175");

        let v6 = "(local) udp host fe80::1:51234 <-> (remote) udp host ::1:54321";
        let parsed_v6 = parse_ice_pair_display(v6).expect("ipv6 pair display should parse");
        assert_eq!(parsed_v6.1, "fe80::1");
        assert_eq!(parsed_v6.3, "::1");
    }
}
