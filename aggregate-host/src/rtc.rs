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
use webrtc::rtcp::packet::Packet as RtcpPacket;
use webrtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use webrtc::rtcp::payload_feedbacks::slice_loss_indication::SliceLossIndication;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::rtp_transceiver::rtp_sender::RTCRtpSender;
use webrtc::stats::{ICECandidatePairStats, ICECandidateStats, StatsReportType};
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

use crate::capture::{
    capture_display_rgba_with_virtual, encode_frame_jpeg, list_display_infos_tagged,
    list_displays_tagged, max_width_for_bitrate, query_host_cursor_normalized,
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
use crate::virtual_display::VirtualDisplayManager;

pub struct ActiveRtcSession {
    pub session_id: String,
    pub peer_pubkey: String,
    pub guest_invite_id: Option<String>,
    peer_connection: Arc<RTCPeerConnection>,
    input: InputController,
    shutdown_tx: watch::Sender<bool>,
    alive: Arc<AtomicBool>,
    ended_notified: Arc<AtomicBool>,
    signal_pool: NostrSignalPool,
    virtual_displays: Arc<std::sync::Mutex<VirtualDisplayManager>>,
    displays_changed_tx: tokio::sync::mpsc::UnboundedSender<()>,
}

pub struct OfferParams {
    pub session_id: String,
    pub peer_pubkey: String,
    pub offer_sdp: String,
    pub client_nonce: String,
    pub display_index: usize,
    pub max_fps: u32,
    pub max_bitrate_kbps: u32,
    pub conversation_key: [u8; 32],
    pub ice_servers: Vec<String>,
    pub signal_pool: NostrSignalPool,
    pub view_only: bool,
    pub guest_invite_id: Option<String>,
    pub virtual_displays: Arc<std::sync::Mutex<VirtualDisplayManager>>,
    pub displays_changed_tx: tokio::sync::mpsc::UnboundedSender<()>,
}

async fn send_encrypted_control_msg(
    dc: &RTCDataChannel,
    cipher: &SessionCipher,
    tx_seq: &AtomicU64,
    msg: &ControlMsg,
) {
    if let Ok(bytes) = serde_json::to_vec(msg) {
        let next_seq = tx_seq.fetch_add(1, Ordering::SeqCst);
        if let Ok(pkt) = cipher.encrypt_packet(DIR_HOST_TO_OWNER, next_seq, &bytes) {
            let _ = dc.send(&Bytes::from(pkt)).await;
        }
    }
}

/// Enforces `view_only` on guest sessions: allows display/quality/ping control while blocking
/// all pointer, keyboard, text, combo, and clipboard injection.
pub(crate) fn is_control_msg_allowed_in_view_only(msg: &ControlMsg) -> bool {
    matches!(
        msg,
        ControlMsg::Ping { .. } | ControlMsg::Ds { .. } | ControlMsg::Q { .. }
    )
}

fn publish_guest_status_once(
    pool: &NostrSignalPool,
    ended_notified: &AtomicBool,
    guest_invite_id: Option<&str>,
    session_id: &str,
    peer_pubkey: &str,
    status: &str,
) {
    let Some(invite_id) = guest_invite_id else {
        return;
    };
    if ended_notified.swap(true, Ordering::SeqCst) {
        return;
    }
    let payload = SignalPayload::GuestInviteStatus {
        v: 1,
        invite_id: invite_id.to_string(),
        status: status.to_string(),
        session_id: Some(session_id.to_string()),
        guest_pubkey: Some(peer_pubkey.to_string()),
        ts: now_unix_ms(),
    };
    if let Err(err) = pool.publish_payload(&payload, vec![]) {
        debug!(error = %err, status, "Failed to publish guest-invite-status");
    }
}

/// Immediately tears down all active virtual extended displays (idempotently) and notifies
/// the daemon loop so dead session state and `busy: false` presence publish right away.
async fn cleanup_virtual_displays(
    vdisp: &Arc<std::sync::Mutex<VirtualDisplayManager>>,
    displays_changed_tx: &tokio::sync::mpsc::UnboundedSender<()>,
    reason: &'static str,
) {
    let mgr = Arc::clone(vdisp);
    let had_virtual = tokio::task::spawn_blocking(move || {
        let mut guard = mgr.lock().unwrap_or_else(|e| e.into_inner());
        let snap = guard.snapshot();
        let had_any =
            !snap.native_ids.is_empty() || !snap.names.is_empty() || !snap.regions.is_empty();
        guard.remove_all();
        if had_any {
            // Brief settle so macOS WindowServer / Linux XRandR clears removed virtual monitors
            // before presence enumerates remaining physical displays.
            std::thread::sleep(Duration::from_millis(120));
        }
        had_any
    })
    .await
    .unwrap_or(false);

    if had_virtual {
        info!(reason, "Removed all virtual extended displays on session end");
    }
    let _ = displays_changed_tx.send(());
}

impl ActiveRtcSession {
    pub async fn accept_offer(params: OfferParams) -> Result<Self> {
        let initial_snap = params
            .virtual_displays
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot();
        let displays = list_displays_tagged(Some(&initial_snap));
        let initial_idx = params.display_index.min(displays.len().saturating_sub(1));
        let initial_bounds = displays[initial_idx].clone();
        let all_display_infos = displays.iter().map(|d| d.info.clone()).collect::<Vec<_>>();
        let peer_pubkey = params.peer_pubkey.clone();
        let guest_invite_id = params.guest_invite_id.clone();
        let is_guest = guest_invite_id.is_some();
        let view_only = params.view_only;
        let virtual_displays = Arc::clone(&params.virtual_displays);
        let displays_changed_tx = params.displays_changed_tx.clone();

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

        let (video_track, video_sender): (
            Option<Arc<TrackLocalStaticSample>>,
            Option<Arc<RTCRtpSender>>,
        ) = if offer_supports_h264 {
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
            let rtp_sender = pc
                .add_track(Arc::clone(&track) as Arc<dyn TrackLocal + Send + Sync>)
                .await?;
            (Some(track), Some(rtp_sender))
        } else {
            (None, None)
        };

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let alive = Arc::new(AtomicBool::new(true));
        let ended_notified = Arc::new(AtomicBool::new(false));
        let peer_connected = Arc::new(AtomicBool::new(false));
        let active_display = Arc::new(AtomicUsize::new(initial_idx));
        let max_fps = Arc::new(AtomicU32::new(params.max_fps.clamp(5, 60)));
        let max_bitrate_kbps = Arc::new(AtomicU32::new(params.max_bitrate_kbps.clamp(300, 12_000)));
        let force_keyframe = Arc::new(AtomicBool::new(true));
        let control_dc: Arc<Mutex<Option<Arc<RTCDataChannel>>>> = Arc::new(Mutex::new(None));
        let pointer_dc: Arc<Mutex<Option<Arc<RTCDataChannel>>>> = Arc::new(Mutex::new(None));
        let tx_seq = Arc::new(AtomicU64::new(1));
        let input = InputController::spawn(initial_bounds.clone());
        let local_host_ips: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));

        // Drain incoming RTCP packets on the video RTPSender and trigger an instant
        // IDR keyframe whenever the viewer sends a PLI / FIR / SLI feedback request.
        if let Some(rtp_sender) = video_sender {
            let kf_rtcp = Arc::clone(&force_keyframe);
            let mut rtcp_shutdown = shutdown_tx.subscribe();
            let sid = params.session_id.clone();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = rtcp_shutdown.changed() => {
                            if *rtcp_shutdown.borrow() {
                                break;
                            }
                        }
                        res = rtp_sender.read_rtcp() => {
                            match res {
                                Ok((pkts, _)) => {
                                    if rtcp_requests_keyframe(&pkts) {
                                        debug!(session_id = %sid, packets = pkts.len(), "RTCP keyframe request (PLI/FIR) received");
                                        kf_rtcp.store(true, Ordering::SeqCst);
                                    }
                                }
                                Err(err) => {
                                    debug!(session_id = %sid, error = %err, "Video RTCP reader loop exited");
                                    break;
                                }
                            }
                        }
                    }
                }
            });
        }

        // Forward locally gathered ICE candidates over NIP-44 Nostr signaling to this session's peer
        {
            let sig_pool = params.signal_pool.clone();
            let sid = params.session_id.clone();
            let target_pk = peer_pubkey.clone();
            let local_ips_ref = Arc::clone(&local_host_ips);
            pc.on_ice_candidate(Box::new(move |cand| {
                let sig_pool = sig_pool.clone();
                let sid = sid.clone();
                let target_pk = target_pk.clone();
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
                    if let Err(err) = sig_pool.publish_payload_to(&target_pk, &payload, vec![]) {
                        debug!(error = %err, "Failed to publish host ICE candidate");
                    }
                })
            }));
        }

        // Monitor peer connection lifecycle, trigger fresh keyframes on Connected,
        // and reject same-machine self-connections.
        {
            let alive_ref = Arc::clone(&alive);
            let ended_ref = Arc::clone(&ended_notified);
            let peer_connected_ref = Arc::clone(&peer_connected);
            let kf_on_connect = Arc::clone(&force_keyframe);
            let shutdown = shutdown_tx.clone();
            let sid = params.session_id.clone();
            let target_pk = peer_pubkey.clone();
            let guest_inv_id = guest_invite_id.clone();
            let sig_pool = params.signal_pool.clone();
            let local_ips_ref = Arc::clone(&local_host_ips);
            let input_ref = input.clone();
            let vdisp_state = Arc::clone(&virtual_displays);
            let displays_changed_state = displays_changed_tx.clone();
            let pc_weak = Arc::downgrade(&pc);
            pc.on_peer_connection_state_change(Box::new(move |state| {
                let alive_ref = Arc::clone(&alive_ref);
                let ended_ref = Arc::clone(&ended_ref);
                let peer_connected_ref = Arc::clone(&peer_connected_ref);
                let kf_on_connect = Arc::clone(&kf_on_connect);
                let shutdown = shutdown.clone();
                let sid = sid.clone();
                let target_pk = target_pk.clone();
                let guest_inv_id = guest_inv_id.clone();
                let sig_pool = sig_pool.clone();
                let local_ips_ref = Arc::clone(&local_ips_ref);
                let input_ref = input_ref.clone();
                let vdisp_cb = Arc::clone(&vdisp_state);
                let displays_changed_cb = displays_changed_state.clone();
                let pc_weak = pc_weak.clone();
                Box::pin(async move {
                    info!(session_id = %sid, state = ?state, "WebRTC peer connection state changed");
                    if state == RTCPeerConnectionState::Connected {
                        peer_connected_ref.store(true, Ordering::SeqCst);
                        kf_on_connect.store(true, Ordering::SeqCst);

                        // Trigger a second IDR keyframe 450ms later in case a mobile browser
                        // attaches its <video> element slightly after ICE+DTLS completes.
                        let kf_delayed = Arc::clone(&kf_on_connect);
                        let alive_delayed = Arc::clone(&alive_ref);
                        let mut delayed_shutdown = shutdown.subscribe();
                        tokio::spawn(async move {
                            tokio::select! {
                                _ = tokio::time::sleep(Duration::from_millis(450)) => {
                                    if alive_delayed.load(Ordering::Relaxed) {
                                        kf_delayed.store(true, Ordering::SeqCst);
                                    }
                                }
                                _ = delayed_shutdown.changed() => {}
                            }
                        });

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
                                    if let Err(err) = sig_pool.publish_payload_to(&target_pk, &disconnect, vec![]) {
                                        debug!(error = %err, "Failed to publish self-connect disconnect signal");
                                    }
                                    publish_guest_status_once(
                                        &sig_pool,
                                        &ended_ref,
                                        guest_inv_id.as_deref(),
                                        &sid,
                                        &target_pk,
                                        "ended",
                                    );
                                    peer_connected_ref.store(false, Ordering::SeqCst);
                                    let was_alive = alive_ref.swap(false, Ordering::SeqCst);
                                    let _ = shutdown.send(true);
                                    input_ref.shutdown();
                                    let _ = pc_ref.close().await;
                                    if was_alive {
                                        cleanup_virtual_displays(
                                            &vdisp_cb,
                                            &displays_changed_cb,
                                            "self-connect-rejected",
                                        )
                                        .await;
                                    }
                                }
                            });
                        }
                    } else if matches!(
                        state,
                        RTCPeerConnectionState::Failed
                            | RTCPeerConnectionState::Disconnected
                            | RTCPeerConnectionState::Closed
                    ) {
                        peer_connected_ref.store(false, Ordering::SeqCst);
                        let was_alive = alive_ref.swap(false, Ordering::SeqCst);
                        let _ = shutdown.send(true);
                        publish_guest_status_once(
                            &sig_pool,
                            &ended_ref,
                            guest_inv_id.as_deref(),
                            &sid,
                            &target_pk,
                            "ended",
                        );
                        if was_alive {
                            cleanup_virtual_displays(
                                &vdisp_cb,
                                &displays_changed_cb,
                                "peer-connection-ended",
                            )
                            .await;
                        }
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
            let pointer_slot = Arc::clone(&pointer_dc);
            let tx_seq_ref = Arc::clone(&tx_seq);
            let vdisp_dc = Arc::clone(&virtual_displays);
            let displays_changed_dc = displays_changed_tx.clone();

            pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
                let label = dc.label().to_string();
                let cipher_msg = Arc::clone(&cipher_dc);
                let input_msg = input_dc.clone();
                let display_msg = Arc::clone(&display_ref);
                let fps_msg = Arc::clone(&fps_ref);
                let bitrate_msg = Arc::clone(&bitrate_ref);
                let kf_msg = Arc::clone(&kf_ref);
                let control_slot_inner = Arc::clone(&control_slot);
                let pointer_slot_inner = Arc::clone(&pointer_slot);
                let tx_seq_msg = Arc::clone(&tx_seq_ref);
                let vdisp_msg = Arc::clone(&vdisp_dc);
                let displays_changed_msg = displays_changed_dc.clone();

                Box::pin(async move {
                    if label != "aggregate-control" && label != "aggregate-pointer" {
                        debug!(label = %label, "Ignoring unknown DataChannel label");
                        return;
                    }
                    let is_control = label == "aggregate-control";
                    if is_control {
                        {
                            let mut slot = control_slot_inner.lock().await;
                            *slot = Some(Arc::clone(&dc));
                        }

                        // Send full live monitor list as soon as the control DataChannel opens
                        let initial_sent = Arc::new(AtomicBool::new(false));
                        if dc.ready_state()
                            == webrtc::data_channel::data_channel_state::RTCDataChannelState::Open
                            && !initial_sent.swap(true, Ordering::SeqCst)
                        {
                            let snap = vdisp_msg
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .snapshot();
                            let disp_msg = ControlMsg::Displays {
                                displays: list_display_infos_tagged(Some(&snap)),
                                active_index: display_msg.load(Ordering::Relaxed),
                            };
                            send_encrypted_control_msg(&dc, &cipher_msg, &tx_seq_msg, &disp_msg)
                                .await;
                        } else {
                            let dc_open = Arc::clone(&dc);
                            let cipher_open = Arc::clone(&cipher_msg);
                            let tx_seq_open = Arc::clone(&tx_seq_msg);
                            let display_open = Arc::clone(&display_msg);
                            let vdisp_open = Arc::clone(&vdisp_msg);
                            let sent_flag = Arc::clone(&initial_sent);
                            dc.on_open(Box::new(move || {
                                let dc_open = Arc::clone(&dc_open);
                                let cipher_open = Arc::clone(&cipher_open);
                                let tx_seq_open = Arc::clone(&tx_seq_open);
                                let display_open = Arc::clone(&display_open);
                                let vdisp_open = Arc::clone(&vdisp_open);
                                let sent_flag = Arc::clone(&sent_flag);
                                Box::pin(async move {
                                    if !sent_flag.swap(true, Ordering::SeqCst) {
                                        let snap = vdisp_open
                                            .lock()
                                            .unwrap_or_else(|e| e.into_inner())
                                            .snapshot();
                                        let disp_msg = ControlMsg::Displays {
                                            displays: list_display_infos_tagged(Some(&snap)),
                                            active_index: display_open.load(Ordering::Relaxed),
                                        };
                                        send_encrypted_control_msg(
                                            &dc_open,
                                            &cipher_open,
                                            &tx_seq_open,
                                            &disp_msg,
                                        )
                                        .await;
                                    }
                                })
                            }));
                        }
                    } else {
                        let mut slot = pointer_slot_inner.lock().await;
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
                        let vdisp_in = Arc::clone(&vdisp_msg);
                        let displays_changed_in = displays_changed_msg.clone();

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

                            if view_only && !is_control_msg_allowed_in_view_only(&ctrl) {
                                debug!("Dropped input event in view-only guest session");
                                return;
                            }

                            match ctrl {
                                ControlMsg::Ping { ts } => {
                                    if is_control {
                                        let pong = ControlMsg::Pong { ts };
                                        send_encrypted_control_msg(
                                            &dc_out,
                                            &cipher_in,
                                            &tx_seq_in,
                                            &pong,
                                        )
                                        .await;
                                    }
                                }
                                ControlMsg::Ds { index } => {
                                    let snap = vdisp_in
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .snapshot();
                                    let all = list_displays_tagged(Some(&snap));
                                    let clamped = index.min(all.len().saturating_sub(1));
                                    display_in.store(clamped, Ordering::SeqCst);
                                    if let Some(b) = all.get(clamped) {
                                        input_in.update_display(b.clone());
                                    }
                                    kf_in.store(true, Ordering::SeqCst);
                                    if is_control {
                                        let disp_msg = ControlMsg::Displays {
                                            displays: all.iter().map(|d| d.info.clone()).collect(),
                                            active_index: clamped,
                                        };
                                        send_encrypted_control_msg(
                                            &dc_out,
                                            &cipher_in,
                                            &tx_seq_in,
                                            &disp_msg,
                                        )
                                        .await;
                                    }
                                }
                                ControlMsg::VdispCreate {
                                    width,
                                    height,
                                    name,
                                    hi_dpi,
                                } => {
                                    if is_guest || !is_control {
                                        debug!("Ignored vdisp-create from guest or non-control channel");
                                        return;
                                    }
                                    let mgr = Arc::clone(&vdisp_in);
                                    let create_res = tokio::task::spawn_blocking(move || {
                                        let mut guard =
                                            mgr.lock().unwrap_or_else(|e| e.into_inner());
                                        let handle = guard.create(
                                            width,
                                            height,
                                            name.as_deref(),
                                            hi_dpi.unwrap_or(false),
                                        )?;
                                        let snap = guard.snapshot();
                                        let all = list_displays_tagged(Some(&snap));
                                        Ok::<_, anyhow::Error>((handle, all))
                                    })
                                    .await;

                                    match create_res {
                                        Ok(Ok((handle, all))) => {
                                            let new_idx = all
                                                .iter()
                                                .position(|d| {
                                                    (handle.native_id != 0
                                                        && d.native_id == handle.native_id)
                                                        || d.info
                                                            .name
                                                            .eq_ignore_ascii_case(&handle.name)
                                                })
                                                .or_else(|| {
                                                    all.iter()
                                                        .rposition(|d| d.info.is_virtual == Some(true))
                                                })
                                                .unwrap_or_else(|| all.len().saturating_sub(1));
                                            display_in.store(new_idx, Ordering::SeqCst);
                                            if let Some(b) = all.get(new_idx) {
                                                input_in.update_display(b.clone());
                                            }
                                            kf_in.store(true, Ordering::SeqCst);
                                            let _ = displays_changed_in.send(());
                                            let disp_msg = ControlMsg::Displays {
                                                displays: all
                                                    .iter()
                                                    .map(|d| d.info.clone())
                                                    .collect(),
                                                active_index: new_idx,
                                            };
                                            send_encrypted_control_msg(
                                                &dc_out,
                                                &cipher_in,
                                                &tx_seq_in,
                                                &disp_msg,
                                            )
                                            .await;
                                        }
                                        Ok(Err(err)) => {
                                            warn!(error = %err, "Failed to create virtual extended display");
                                            let err_msg = ControlMsg::VdispError {
                                                message: err.to_string(),
                                            };
                                            send_encrypted_control_msg(
                                                &dc_out,
                                                &cipher_in,
                                                &tx_seq_in,
                                                &err_msg,
                                            )
                                            .await;
                                        }
                                        Err(err) => {
                                            warn!(error = %err, "Virtual display create task failed");
                                            let err_msg = ControlMsg::VdispError {
                                                message: "Virtual display task failed".to_string(),
                                            };
                                            send_encrypted_control_msg(
                                                &dc_out,
                                                &cipher_in,
                                                &tx_seq_in,
                                                &err_msg,
                                            )
                                            .await;
                                        }
                                    }
                                }
                                ControlMsg::VdispRemove { index } => {
                                    if is_guest || !is_control {
                                        debug!("Ignored vdisp-remove from guest or non-control channel");
                                        return;
                                    }
                                    let target_idx =
                                        index.unwrap_or_else(|| display_in.load(Ordering::Relaxed));
                                    let mgr = Arc::clone(&vdisp_in);
                                    let remove_res = tokio::task::spawn_blocking(move || {
                                        let mut guard =
                                            mgr.lock().unwrap_or_else(|e| e.into_inner());
                                        let snap = guard.snapshot();
                                        let current = list_displays_tagged(Some(&snap));
                                        let target = current.get(target_idx).ok_or_else(|| {
                                            anyhow!("Display index {target_idx} not found")
                                        })?;
                                        let removed = guard.remove_by_native_id(target.native_id)
                                            || guard.remove_by_name(&target.info.name);
                                        if !removed {
                                            return Err(anyhow!(
                                                "Display '{}' is not a virtual extended display",
                                                target.info.name
                                            ));
                                        }
                                        // Allow OS display server to settle after teardown
                                        std::thread::sleep(Duration::from_millis(150));
                                        let next_snap = guard.snapshot();
                                        Ok::<_, anyhow::Error>(list_displays_tagged(Some(
                                            &next_snap,
                                        )))
                                    })
                                    .await;

                                    match remove_res {
                                        Ok(Ok(all)) => {
                                            display_in.store(0, Ordering::SeqCst);
                                            if let Some(primary) = all.first() {
                                                input_in.update_display(primary.clone());
                                            }
                                            kf_in.store(true, Ordering::SeqCst);
                                            let _ = displays_changed_in.send(());
                                            let disp_msg = ControlMsg::Displays {
                                                displays: all
                                                    .iter()
                                                    .map(|d| d.info.clone())
                                                    .collect(),
                                                active_index: 0,
                                            };
                                            send_encrypted_control_msg(
                                                &dc_out,
                                                &cipher_in,
                                                &tx_seq_in,
                                                &disp_msg,
                                            )
                                            .await;
                                        }
                                        Ok(Err(err)) => {
                                            warn!(error = %err, "Failed to remove virtual extended display");
                                            let err_msg = ControlMsg::VdispError {
                                                message: err.to_string(),
                                            };
                                            send_encrypted_control_msg(
                                                &dc_out,
                                                &cipher_in,
                                                &tx_seq_in,
                                                &err_msg,
                                            )
                                            .await;
                                        }
                                        Err(err) => {
                                            warn!(error = %err, "Virtual display remove task failed");
                                            let err_msg = ControlMsg::VdispError {
                                                message: "Virtual display removal task failed"
                                                    .to_string(),
                                            };
                                            send_encrypted_control_msg(
                                                &dc_out,
                                                &cipher_in,
                                                &tx_seq_in,
                                                &err_msg,
                                            )
                                            .await;
                                        }
                                    }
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
            displays: Some(all_display_infos),
            codec: negotiated_codec,
            ts: now_unix_ms(),
        };
        params
            .signal_pool
            .publish_payload_to(&peer_pubkey, &answer_payload, vec![])?;

        // Launch live screen capture & streaming loop
        tokio::spawn(capture_stream_loop(CaptureLoopArgs {
            session_id: params.session_id.clone(),
            video_track,
            control_dc,
            pointer_dc,
            cipher,
            tx_seq,
            active_display,
            max_fps,
            max_bitrate_kbps,
            force_keyframe,
            peer_connected,
            virtual_displays: Arc::clone(&virtual_displays),
            shutdown_rx,
        }));

        Ok(Self {
            session_id: params.session_id,
            peer_pubkey,
            guest_invite_id,
            peer_connection: pc,
            input,
            shutdown_tx,
            alive,
            ended_notified,
            signal_pool: params.signal_pool,
            virtual_displays,
            displays_changed_tx,
        })
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    pub fn notify_guest_ended_once(&self, status: &str) {
        publish_guest_status_once(
            &self.signal_pool,
            &self.ended_notified,
            self.guest_invite_id.as_deref(),
            &self.session_id,
            &self.peer_pubkey,
            status,
        );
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
        let was_alive = self.alive.swap(false, Ordering::SeqCst);
        let _ = self.shutdown_tx.send(true);
        self.input.shutdown();
        let _ = self.peer_connection.close().await;
        if was_alive {
            cleanup_virtual_displays(
                &self.virtual_displays,
                &self.displays_changed_tx,
                "session-closed",
            )
            .await;
        }
    }
}

struct CaptureLoopArgs {
    session_id: String,
    video_track: Option<Arc<TrackLocalStaticSample>>,
    control_dc: Arc<Mutex<Option<Arc<RTCDataChannel>>>>,
    pointer_dc: Arc<Mutex<Option<Arc<RTCDataChannel>>>>,
    cipher: Arc<SessionCipher>,
    tx_seq: Arc<AtomicU64>,
    active_display: Arc<AtomicUsize>,
    max_fps: Arc<AtomicU32>,
    max_bitrate_kbps: Arc<AtomicU32>,
    force_keyframe: Arc<AtomicBool>,
    peer_connected: Arc<AtomicBool>,
    virtual_displays: Arc<std::sync::Mutex<VirtualDisplayManager>>,
    shutdown_rx: watch::Receiver<bool>,
}

async fn capture_stream_loop(mut args: CaptureLoopArgs) {
    #[cfg(feature = "h264")]
    let mut h264_encoder: Option<H264VideoEncoder> = None;
    #[cfg(feature = "h264")]
    let mut last_keyframe_at: Option<Instant> = None;
    let mut h264_disabled = args.video_track.is_none();
    let mut consecutive_capture_errors = 0u32;
    let mut last_cursor_sent: Option<(f64, f64, bool, Instant)> = None;
    let mut last_cursor_display_idx: usize = usize::MAX;

    loop {
        if *args.shutdown_rx.borrow() {
            break;
        }
        // Wait until ICE + DTLS reaches Connected before encoding Frame #1 so the
        // very first H.264 sample delivered over SRTP is always a fresh SPS+PPS+IDR keyframe.
        if !args.peer_connected.load(Ordering::Relaxed) {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(50)) => continue,
                _ = args.shutdown_rx.changed() => break,
            }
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
        let vdisp_snap = args
            .virtual_displays
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot();

        let capture_res = tokio::task::spawn_blocking(move || {
            let (frame, active_bounds) =
                capture_display_rgba_with_virtual(display_idx, max_w, Some(&vdisp_snap))?;
            let cursor = query_host_cursor_normalized(&active_bounds);
            Ok::<_, anyhow::Error>((frame, cursor))
        })
        .await;

        let (frame, cursor_opt) = match capture_res {
            Ok(Ok(pair)) => {
                consecutive_capture_errors = 0;
                pair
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

        // Stream host hardware mouse cursor coordinates over the encrypted pointer channel
        // (falling back to control channel) whenever position/visibility changes or every ~1s.
        if let Some((raw_x, raw_y, visible)) = cursor_opt {
            let qx = (raw_x * 10_000.0).round() / 10_000.0;
            let qy = (raw_y * 10_000.0).round() / 10_000.0;
            let should_send = match last_cursor_sent {
                None => true,
                Some((prev_x, prev_y, prev_vis, sent_at)) => {
                    display_idx != last_cursor_display_idx
                        || visible != prev_vis
                        || (visible
                            && ((qx - prev_x).abs() >= 0.001 || (qy - prev_y).abs() >= 0.001))
                        || (visible && sent_at.elapsed() >= Duration::from_secs(1))
                }
            };
            if should_send {
                let target_dc = {
                    let ptr = args.pointer_dc.lock().await.clone();
                    match ptr {
                        Some(dc)
                            if dc.ready_state()
                                == webrtc::data_channel::data_channel_state::RTCDataChannelState::Open =>
                        {
                            Some(dc)
                        }
                        _ => {
                            let ctrl = args.control_dc.lock().await.clone();
                            ctrl.filter(|dc| {
                                dc.ready_state()
                                    == webrtc::data_channel::data_channel_state::RTCDataChannelState::Open
                            })
                        }
                    }
                };
                if let Some(dc) = target_dc {
                    let cursor_msg = ControlMsg::Cursor {
                        x: qx,
                        y: qy,
                        visible,
                    };
                    send_encrypted_control_msg(&dc, &args.cipher, &args.tx_seq, &cursor_msg).await;
                    last_cursor_sent = Some((qx, qy, visible, Instant::now()));
                    last_cursor_display_idx = display_idx;
                }
            }
        }

        let frame_duration = Duration::from_millis((1000 / fps.max(1)) as u64);

        #[cfg(feature = "h264")]
        if !h264_disabled {
            if let Some(ref track) = args.video_track {
                let mut keyframe_sent = false;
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
                    let forced = args.force_keyframe.swap(false, Ordering::SeqCst);
                    let periodic_due = last_keyframe_at
                        .map(|t| t.elapsed() >= Duration::from_secs(2))
                        .unwrap_or(true);
                    if forced || periodic_due {
                        enc.force_keyframe();
                        keyframe_sent = true;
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
                            if keyframe_sent {
                                args.force_keyframe.store(true, Ordering::SeqCst);
                            }
                        } else if keyframe_sent {
                            last_keyframe_at = Some(Instant::now());
                        }
                    }
                    Ok(_) => {
                        if keyframe_sent {
                            args.force_keyframe.store(true, Ordering::SeqCst);
                        }
                    }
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

fn direct_peer_locality(pair: &str, local_ips: &HashSet<String>) -> Option<bool> {
    let (local_type, local, remote_type, remote) = parse_ice_pair_display(pair)?;
    // A public NAT address or a relay can represent multiple computers.
    if local_type != "host" || !matches!(remote_type.as_str(), "host" | "prflx") {
        return None;
    }
    let local = normalize_ip_addr(&local).parse::<std::net::IpAddr>().ok()?;
    let remote = normalize_ip_addr(&remote)
        .parse::<std::net::IpAddr>()
        .ok()?;
    if local.is_unspecified() || remote.is_unspecified() {
        return None;
    }
    Some(is_same_machine_ice_pair(
        &local.to_string(),
        &remote.to_string(),
        local_ips,
    ))
}

pub(crate) async fn owner_is_local(pc: &RTCPeerConnection) -> Option<bool> {
    let pair = pc
        .sctp()
        .transport()
        .ice_transport()
        .get_selected_candidate_pair()
        .await?;
    let mut local_ips = HashSet::new();
    for report in pc.get_stats().await.reports.values() {
        if let StatsReportType::LocalCandidate(candidate) = report {
            if candidate.candidate_type == CandidateType::Host {
                local_ips.insert(normalize_ip_addr(&candidate.ip));
            }
        }
    }
    direct_peer_locality(&pair.to_string(), &local_ips)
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

fn rtcp_requests_keyframe(packets: &[Box<dyn RtcpPacket + Send + Sync>]) -> bool {
    packets.iter().any(|pkt| {
        let any = pkt.as_any();
        any.is::<PictureLossIndication>()
            || any.is::<FullIntraRequest>()
            || any.is::<SliceLossIndication>()
    })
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
    fn only_direct_connections_identify_the_owners_computer() {
        let ips = HashSet::from(["192.168.8.4".to_string()]);
        let check = |local: &str, remote: &str| {
            direct_peer_locality(
                &format!("(local) udp {local}:123 <-> (remote) udp {remote}:456"),
                &ips,
            )
        };
        assert_eq!(check("host 10.0.0.2", "prflx 10.0.0.2"), Some(true));
        assert_eq!(check("host 10.0.0.2", "host 192.168.8.4"), Some(true));
        assert_eq!(check("host 10.0.0.2", "host 10.0.0.3"), Some(false));
        assert_eq!(check("host ::1", "host ::1"), Some(true));
        assert_eq!(check("host 10.0.0.2", "host device.local"), None);
        assert_eq!(check("host 10.0.0.2", "host 0.0.0.0"), None);
        assert_eq!(check("host 10.0.0.2", "relay 10.0.0.2"), None);
        assert_eq!(check("srflx 203.0.113.1", "prflx 203.0.113.1"), None);
        assert_eq!(check("host 10.0.0.2", "srflx 10.0.0.2"), None);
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

    #[test]
    fn rtcp_pli_fir_triggers_keyframe_but_rr_does_not() {
        use webrtc::rtcp::receiver_report::ReceiverReport;

        let rr: Vec<Box<dyn RtcpPacket + Send + Sync>> = vec![Box::new(ReceiverReport::default())];
        assert!(!rtcp_requests_keyframe(&rr));

        let pli: Vec<Box<dyn RtcpPacket + Send + Sync>> =
            vec![Box::new(PictureLossIndication::default())];
        assert!(rtcp_requests_keyframe(&pli));

        let fir: Vec<Box<dyn RtcpPacket + Send + Sync>> =
            vec![Box::new(FullIntraRequest::default())];
        assert!(rtcp_requests_keyframe(&fir));

        let sli: Vec<Box<dyn RtcpPacket + Send + Sync>> =
            vec![Box::new(SliceLossIndication::default())];
        assert!(rtcp_requests_keyframe(&sli));
    }

    #[test]
    fn view_only_permits_ping_display_quality_and_blocks_all_input() {
        assert!(is_control_msg_allowed_in_view_only(&ControlMsg::Ping { ts: 1 }));
        assert!(is_control_msg_allowed_in_view_only(&ControlMsg::Ds { index: 1 }));
        assert!(is_control_msg_allowed_in_view_only(&ControlMsg::Q {
            fps: 30,
            bitrate_kbps: 2500,
        }));

        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::Mm { x: 0.5, y: 0.5 }));
        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::Md {
            b: 0,
            x: 0.5,
            y: 0.5,
        }));
        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::Mu {
            b: 0,
            x: 0.5,
            y: 0.5,
        }));
        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::Mw {
            dx: 0.0,
            dy: 10.0,
        }));
        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::Kd {
            code: "KeyA".into(),
            key: "a".into(),
            shift: None,
            ctrl: None,
            alt: None,
            meta: None,
        }));
        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::Ku {
            code: "KeyA".into(),
            key: "a".into(),
            shift: None,
            ctrl: None,
            alt: None,
            meta: None,
        }));
        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::Txt {
            text: "hi".into(),
        }));
        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::Combo {
            name: "ctrl-c".into(),
        }));
        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::Cb {
            text: "secret".into(),
        }));
        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::VdispCreate {
            width: 1920,
            height: 1080,
            name: None,
            hi_dpi: None,
        }));
        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::VdispRemove {
            index: Some(1),
        }));
        assert!(!is_control_msg_allowed_in_view_only(&ControlMsg::Cursor {
            x: 0.5,
            y: 0.5,
            visible: true,
        }));
    }
}
