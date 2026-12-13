mod capture;
mod cloud;
mod cloud_rtc;
#[cfg(unix)]
mod ssh;
#[cfg(unix)]
mod ssh_shell;
mod config;
mod crypto;
mod input;
mod nostr_signal;
mod rtc;
mod service;
mod tray;
mod updater;
mod virtual_display;

use anyhow::Result;
use clap::{Parser, Subcommand};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

use crate::capture::{list_display_infos, list_display_infos_tagged, list_displays_tagged};
use crate::config::{default_config_path, HostConfig};
use crate::crypto::{compute_pair_proof, nip44_conversation_key};
use crate::nostr_signal::{now_unix_ms, NostrSignalPool, SignalPayload};
use crate::rtc::{ActiveRtcSession, OfferParams};
use crate::virtual_display::VirtualDisplayManager;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn sha256_hex_lowercase(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, Clone)]
struct PendingGuestInvite {
    invite_id: String,
    secret_hash: String,
    expires_at: u64,
    view_only: bool,
    #[allow(dead_code)]
    label: Option<String>,
}

/// Strictly RAM-only store for pending single-use guest invites (never persisted to disk).
#[derive(Debug, Default)]
struct GuestInviteStore {
    pending: HashMap<String, PendingGuestInvite>,
}

impl GuestInviteStore {
    fn prune_expired(&mut self, now_ms: u64) {
        self.pending.retain(|_, inv| inv.expires_at > now_ms);
    }

    /// Registers a single active pending guest invite, evicting all previously pending invites
    /// and returning any evicted invite IDs other than `clean_id`.
    fn insert(
        &mut self,
        invite_id: String,
        secret_hash: String,
        expires_at: u64,
        view_only: bool,
        label: Option<String>,
        now_ms: u64,
    ) -> std::result::Result<Vec<String>, String> {
        self.prune_expired(now_ms);
        let clean_id = invite_id.trim().to_string();
        if clean_id.is_empty() || clean_id.len() > 64 {
            return Err("Invalid inviteId".to_string());
        }
        let clean_hash = secret_hash.trim().to_ascii_lowercase();
        if clean_hash.len() != 64 || !clean_hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("Invalid secretHash (expected 64-char hex SHA-256)".to_string());
        }
        if expires_at <= now_ms {
            return Err("Invite expiry timestamp is already in the past".to_string());
        }
        // Strictly 1 active pending guest invite per host: evict all prior pending invites.
        let replaced_ids: Vec<String> = self
            .pending
            .drain()
            .map(|(id, _)| id)
            .filter(|id| id != &clean_id)
            .collect();
        self.pending.insert(
            clean_id.clone(),
            PendingGuestInvite {
                invite_id: clean_id,
                secret_hash: clean_hash,
                expires_at,
                view_only,
                label,
            },
        );
        Ok(replaced_ids)
    }

    fn revoke(&mut self, invite_id: &str) -> bool {
        self.pending.remove(invite_id.trim()).is_some()
    }

    /// Verifies and atomically consumes (burns) a pending single-use guest invite.
    fn claim_atomic(
        &mut self,
        invite_id: &str,
        invite_secret: &str,
        now_ms: u64,
    ) -> std::result::Result<PendingGuestInvite, &'static str> {
        let clean_id = invite_id.trim();
        let Some(existing) = self.pending.get(clean_id) else {
            return Err("invite-invalid");
        };
        if now_ms > existing.expires_at {
            self.pending.remove(clean_id);
            return Err("invite-expired");
        }
        let normalized_secret = invite_secret.trim().to_ascii_lowercase();
        if normalized_secret.is_empty() {
            return Err("invite-invalid");
        }
        let candidate_hash = sha256_hex_lowercase(normalized_secret.as_bytes());
        if !constant_time_eq_bytes(candidate_hash.as_bytes(), existing.secret_hash.as_bytes()) {
            return Err("invite-invalid");
        }
        // Atomically burn on first valid connect (strict single-use!)
        self.pending.remove(clean_id).ok_or("invite-invalid")
    }
}

#[derive(Parser, Debug)]
#[command(
    name = "aggregate-host",
    version = VERSION,
    about = "End-to-end encrypted peer-to-peer remote desktop host daemon for Agnostr Aggregate"
)]
struct Cli {
    /// Custom path to config.toml
    #[arg(long, global = true, env = "AGGREGATE_CONFIG")]
    config: Option<PathBuf>,

    /// Enable verbose debug logs
    #[arg(long, short, global = true)]
    verbose: bool,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Configure owner Nostr pubkey, persistent host keypair, device name, and relays
    Setup {
        /// Owner Nostr public key (npub1... or 64-char hex)
        #[arg(long, env = "AGGREGATE_OWNER")]
        owner: String,

        /// Friendly device name displayed in the Aggregate dashboard
        #[arg(long, env = "AGGREGATE_NAME")]
        name: Option<String>,

        /// Optional 32-char hex pairing token from the Aggregate setup screen
        #[arg(long, env = "AGGREGATE_PAIR_TOKEN")]
        pair_token: Option<String>,

        /// Signaling Nostr relays (may be repeated or comma-separated)
        #[arg(long = "relay", env = "AGGREGATE_RELAYS")]
        relays: Vec<String>,
    },

    /// Run the Aggregate P2P remote desktop host daemon in the foreground
    Run {
        /// Show the native system tray while the daemon runs
        #[arg(long)]
        tray: bool,
    },

    /// Create or print the dedicated SSH host key as a known_hosts entry (locally).
    #[cfg(unix)]
    SshHostKey,

    /// Allow the owner to approve SSH clients on this host. Restart to apply.
    #[cfg(unix)]
    SshEnable,

    /// Disable SSH and invalidate approved clients. Restart to apply.
    #[cfg(unix)]
    SshDisable,

    /// Request approval in Aggregate and install a pinned OpenSSH alias.
    #[cfg(unix)]
    SshEnroll {
        #[arg(long)]
        host: String,
        #[arg(long, default_value = "my-aggregate")]
        alias: String,
        /// Verify the SSH fingerprint shown by Aggregate or the destination.
        #[arg(long)]
        fingerprint: String,
        /// Store a new device key in a private file on a headless client without a keychain.
        #[arg(long)]
        file_store: bool,
        #[arg(long = "relay")]
        relays: Vec<String>,
    },

    /// Carry SSH over an approved Aggregate connection (OpenSSH ProxyCommand).
    #[cfg(unix)]
    SshProxy {
        #[arg(long)]
        host: String,
    },

    /// Install and start aggregate-host as a background OS login service
    InstallService,

    /// Restart the running background OS login service without modifying or re-signing the app bundle
    RestartService,

    /// Stop and remove the background OS login service
    UninstallService,

    /// Trigger OS screen recording & accessibility permission prompts (macOS Aggregate Host.app)
    RequestPermissions {
        /// Do not automatically open System Settings if permissions are still pending
        #[arg(long)]
        no_open: bool,

        /// Internal flag when re-launched inside Aggregate Host.app via LaunchServices
        #[arg(long, hide = true)]
        in_bundle: bool,
    },

    /// Print configured host identity, owner pubkey, displays, and service status
    Status,

    /// Immediately terminate any active remote control or view-only session on this host
    Disconnect,

    /// Download or build the latest verified Aggregate Host release, update the service, and restart
    Update {
        /// Optional target version to compare against before updating
        #[arg(long)]
        target_version: Option<String>,
    },
}

fn current_os_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        _ => "linux",
    }
}

fn build_presence_payload(
    cfg: &HostConfig,
    busy: bool,
    virtual_displays: &Arc<StdMutex<VirtualDisplayManager>>,
) -> SignalPayload {
    let pair_proof = cfg
        .pair_token
        .as_deref()
        .map(|token| compute_pair_proof(token, &cfg.host_pubkey));
    let mut capabilities = vec![
        "video".to_string(),
        "input".to_string(),
        "clipboard".to_string(),
        "multi-display".to_string(),
        "remote-update".to_string(),
        "locality-v1".to_string(),
        "guest-invite".to_string(),
    ];
    #[cfg(unix)]
    if cfg.ssh.is_some() {
        capabilities.push("ssh-v1".to_string());
    }
    if cfg.cloud.quota_bytes > 0 {
        capabilities.push("cloud-v1".to_string());
    } else {
        capabilities.push("cloud-disabled".to_string());
    }
    if virtual_display::is_supported() {
        capabilities.push("virtual-display".to_string());
    }
    #[cfg(target_os = "macos")]
    {
        let (screen_ok, ax_ok) = service::check_os_permissions();
        if !screen_ok {
            capabilities.push("screen-recording-missing".to_string());
        }
        if !ax_ok {
            capabilities.push("accessibility-missing".to_string());
        }
    }
    let vdisp_snap = virtual_displays
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .snapshot();
    SignalPayload::Presence {
        v: 1,
        device_id: cfg.device_id.clone(),
        name: cfg.device_name.clone(),
        os: current_os_name().to_string(),
        arch: std::env::consts::ARCH.to_string(),
        version: VERSION.to_string(),
        displays: list_display_infos_tagged(Some(&vdisp_snap)),
        capabilities,
        busy,
        pair_proof,
        ts: now_unix_ms(),
    }
}

fn publish_presence(
    pool: &NostrSignalPool,
    cfg: &HostConfig,
    busy: bool,
    virtual_displays: &Arc<StdMutex<VirtualDisplayManager>>,
) {
    let payload = build_presence_payload(cfg, busy, virtual_displays);
    let extra_tags = vec![vec!["d".to_string(), cfg.device_id.clone()]];
    if let Err(err) = pool.publish_payload(&payload, extra_tags) {
        warn!(error = %err, "Failed to publish Aggregate presence");
    }
}

fn should_accept_disconnect_signal(
    active_session_id: &str,
    active_peer_pubkey: &str,
    requested_session_id: &str,
    sender_pubkey: &str,
    is_owner: bool,
) -> bool {
    let authorized = is_owner || sender_pubkey.eq_ignore_ascii_case(active_peer_pubkey);
    if !authorized {
        return false;
    }
    let req_trimmed = requested_session_id.trim();
    (is_owner && req_trimmed == "*") || active_session_id == req_trimmed
}

#[cfg(unix)]
async fn recv_unix_signal(sig: &mut Option<tokio::signal::unix::Signal>) {
    match sig {
        Some(s) => {
            s.recv().await;
        }
        None => std::future::pending::<()>().await,
    }
}

#[cfg(not(unix))]
async fn recv_unix_signal(_sig: &mut Option<()>) {
    std::future::pending::<()>().await;
}

async fn terminate_active_session_locally(
    active_session: &mut Option<ActiveRtcSession>,
    pool: &NostrSignalPool,
    cfg: &HostConfig,
    cfg_path: &std::path::Path,
    virtual_displays: &Arc<StdMutex<VirtualDisplayManager>>,
    reason: &str,
) {
    if let Some(sess) = active_session.take() {
        info!(
            session_id = %sess.session_id,
            peer = %sess.peer_pubkey,
            reason,
            "Ending active remote session locally on host"
        );
        let payload = SignalPayload::Disconnect {
            v: 1,
            session_id: sess.session_id.clone(),
            reason: Some(reason.to_string()),
            ts: now_unix_ms(),
        };
        if sess.peer_pubkey.eq_ignore_ascii_case(&cfg.owner_pubkey) {
            let _ = pool.publish_payload(&payload, vec![]);
        } else {
            let _ = pool.publish_payload_to(&sess.peer_pubkey, &payload, vec![]);
        }
        sess.notify_guest_ended_once("ended");
        sess.close().await;
    }
    service::write_daemon_status(cfg_path, false);
    publish_presence(pool, cfg, false, virtual_displays);
}

async fn run_daemon(
    mut cfg: HostConfig,
    cfg_path: &std::path::Path,
    mut controls: Option<&mut tokio::sync::mpsc::Receiver<tray::LocalControl>>,
) -> Result<Option<Box<HostConfig>>> {
    let _ = service::consume_local_disconnect_request(cfg_path);
    service::write_daemon_status(cfg_path, false);
    let conversation_key = nip44_conversation_key(&cfg.host_secret_key, &cfg.owner_pubkey)?;
    info!(
        device = %cfg.device_name,
        host_npub = %cfg.host_npub().unwrap_or_else(|_| cfg.host_pubkey.clone()),
        owner_npub = %cfg.owner_npub().unwrap_or_else(|_| cfg.owner_pubkey.clone()),
        relays = cfg.relays.len(),
        virtual_display_supported = virtual_display::is_supported(),
        "Starting Agnostr Aggregate host daemon"
    );

    let (pool, mut inbound_rx, mut relay_workers) = NostrSignalPool::start(
        cfg.relays.clone(),
        cfg.host_secret_key.clone(),
        cfg.host_pubkey.clone(),
        cfg.owner_pubkey.clone(),
        conversation_key,
    );
    let mut cloud_sessions = cloud_rtc::Sessions::new(&mut cfg, cfg_path);
    #[cfg(unix)]
    let mut ssh_sessions = ssh::Sessions::new(&cfg, cfg_path);
    #[cfg(unix)]
    if !ssh_sessions.enabled() {
        cfg.ssh = None;
    }

    let virtual_displays = Arc::new(StdMutex::new(VirtualDisplayManager::default()));
    let (displays_changed_tx, mut displays_changed_rx) =
        tokio::sync::mpsc::unbounded_channel::<()>();

    // Give relays a brief moment to complete WebSocket handshake before first presence
    tokio::time::sleep(Duration::from_millis(800)).await;
    publish_presence(&pool, &cfg, false, &virtual_displays);

    let mut presence_tick = tokio::time::interval(Duration::from_secs(25));
    presence_tick.tick().await;

    let mut disconnect_poll = tokio::time::interval(Duration::from_millis(250));
    disconnect_poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    disconnect_poll.tick().await;

    #[cfg(unix)]
    let mut sigusr1 = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::user_defined1())
        .ok();
    #[cfg(not(unix))]
    let mut sigusr1: Option<()> = None;

    let mut active_session: Option<ActiveRtcSession> = None;
    let mut guest_invites = GuestInviteStore::default();

    #[cfg(unix)]
    let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    #[cfg(not(unix))]
    let mut sigterm: Option<()> = None;
    #[allow(unused_mut)]
    let mut last_ssh: Option<String> = None;
    let mut replacement = None;
    loop {
        tokio::select! {
            action = async {
                match controls.as_mut() {
                    Some(rx) => rx.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                match action {
                    Some(tray::LocalControl::Disconnect) => {
                        #[cfg(unix)]
                        ssh_sessions.disconnect();
                        terminate_active_session_locally(
                            &mut active_session, &pool, &cfg, cfg_path, &virtual_displays,
                            "host-local-disconnect",
                        ).await;
                    }
                    Some(tray::LocalControl::Reload(next)) => {
                        replacement = Some(next);
                        break;
                    }
                    None => controls = None, // Failed UI must never stop hosting.
                }
            }
            _ = recv_unix_signal(&mut sigterm) => break,
            _ = tokio::signal::ctrl_c() => {
                info!("Received shutdown signal, closing Aggregate host");
                break;
            }
            _ = recv_unix_signal(&mut sigusr1) => {
                let _ = service::consume_local_disconnect_request(cfg_path);
                #[cfg(unix)]
                ssh_sessions.disconnect();
                terminate_active_session_locally(
                    &mut active_session,
                    &pool,
                    &cfg,
                    cfg_path,
                    &virtual_displays,
                    "host-local-disconnect",
                )
                .await;
            }
            _ = disconnect_poll.tick() => {
                #[cfg(unix)]
                if ssh_sessions.connected() != last_ssh.as_deref() {
                    last_ssh = ssh_sessions.connected().map(str::to_owned);
                    service::write_status(cfg_path, active_session.is_some(), last_ssh.as_deref());
                }
                if service::consume_local_disconnect_request(cfg_path) {
                    #[cfg(unix)]
                    ssh_sessions.disconnect();
                    terminate_active_session_locally(
                        &mut active_session,
                        &pool,
                        &cfg,
                        cfg_path,
                        &virtual_displays,
                        "host-local-disconnect",
                    )
                    .await;
                }
            }
            Some(()) = displays_changed_rx.recv() => {
                if let Some(ref sess) = active_session {
                    if !sess.is_alive() {
                        sess.notify_guest_ended_once("ended");
                        sess.close().await;
                        active_session = None;
                        service::write_status(cfg_path, false, last_ssh.as_deref());
                    }
                }
                publish_presence(&pool, &cfg, active_session.is_some(), &virtual_displays);
            }
            _ = presence_tick.tick() => {
                guest_invites.prune_expired(now_unix_ms());
                if let Some(ref sess) = active_session {
                    if !sess.is_alive() {
                        sess.notify_guest_ended_once("ended");
                        sess.close().await;
                        active_session = None;
                    }
                }
                service::write_status(cfg_path, active_session.is_some(), last_ssh.as_deref());
                publish_presence(&pool, &cfg, active_session.is_some(), &virtual_displays);
            }
            incoming = inbound_rx.recv() => {
                let Some(inbound) = incoming else { break };
                match inbound.payload {
                    SignalPayload::SshOffer { .. } => {
                        #[cfg(unix)]
                        ssh_sessions.offer(&cfg, &pool, inbound);
                    }
                    control @ (SignalPayload::SshEnroll { .. } | SignalPayload::SshManage { .. }) => {
                        #[cfg(unix)]
                        ssh_sessions.control(&pool, &inbound.sender_pubkey, control).await;
                        #[cfg(not(unix))]
                        let _ = control;
                    }
                    offer @ (SignalPayload::CloudOffer { .. } | SignalPayload::PickupOffer { .. }) => {
                        cloud_sessions.offer(&cfg, &pool, inbound.sender_pubkey, offer);
                    }
                    SignalPayload::PingHosts { .. } => {
                        if !inbound.is_owner {
                            continue;
                        }
                        let busy = active_session.as_ref().map(|s| s.is_alive()).unwrap_or(false);
                        publish_presence(&pool, &cfg, busy, &virtual_displays);
                    }
                    SignalPayload::CreateGuestInvite {
                        invite_id,
                        secret_hash,
                        expires_at,
                        view_only,
                        label,
                        ..
                    } => {
                        if !inbound.is_owner {
                            continue;
                        }
                        let now_ms = now_unix_ms();
                        let ack = match guest_invites.insert(
                            invite_id.clone(),
                            secret_hash,
                            expires_at,
                            view_only.unwrap_or(false),
                            label,
                            now_ms,
                        ) {
                            Ok(replaced_ids) => {
                                for old_id in &replaced_ids {
                                    info!(
                                        replaced_invite_id = %old_id,
                                        new_invite_id = %invite_id,
                                        "Revoked previous pending guest invite due to new link generation"
                                    );
                                    let _ = pool.publish_payload(
                                        &SignalPayload::GuestInviteStatus {
                                            v: 1,
                                            invite_id: old_id.clone(),
                                            status: "revoked".to_string(),
                                            session_id: None,
                                            guest_pubkey: None,
                                            ts: now_ms,
                                        },
                                        vec![],
                                    );
                                }
                                if active_session
                                    .as_ref()
                                    .and_then(|s| s.guest_invite_id.as_ref())
                                    .is_some()
                                {
                                    if let Some(prev_guest) = active_session.take() {
                                        info!(
                                            session_id = %prev_guest.session_id,
                                            previous_invite_id = ?prev_guest.guest_invite_id,
                                            new_invite_id = %invite_id,
                                            "Terminating active guest session because owner generated a replacement link"
                                        );
                                        let _ = pool.publish_payload_to(
                                            &prev_guest.peer_pubkey,
                                            &SignalPayload::Disconnect {
                                                v: 1,
                                                session_id: prev_guest.session_id.clone(),
                                                reason: Some("invite-replaced".to_string()),
                                                ts: now_ms,
                                            },
                                            vec![],
                                        );
                                        prev_guest.notify_guest_ended_once("ended");
                                        prev_guest.close().await;
                                        service::write_status(cfg_path, false, last_ssh.as_deref());
                                        publish_presence(&pool, &cfg, false, &virtual_displays);
                                    }
                                }
                                info!(
                                    invite_id = %invite_id,
                                    view_only = view_only.unwrap_or(false),
                                    expires_at,
                                    replaced_count = replaced_ids.len(),
                                    "Registered RAM-only single-use guest invite"
                                );
                                SignalPayload::GuestInviteAck {
                                    v: 1,
                                    invite_id,
                                    ok: true,
                                    expires_at,
                                    error: None,
                                    ts: now_ms,
                                }
                            }
                            Err(err) => {
                                warn!(invite_id = %invite_id, error = %err, "Rejected create-guest-invite request");
                                SignalPayload::GuestInviteAck {
                                    v: 1,
                                    invite_id,
                                    ok: false,
                                    expires_at,
                                    error: Some(err),
                                    ts: now_ms,
                                }
                            }
                        };
                        if let Err(err) = pool.publish_payload(&ack, vec![]) {
                            warn!(error = %err, "Failed to publish guest-invite-ack");
                        }
                    }
                    SignalPayload::RevokeGuestInvite { invite_id, .. } => {
                        if !inbound.is_owner {
                            continue;
                        }
                        let removed_pending = guest_invites.revoke(&invite_id);
                        let mut terminated_active = false;
                        if let Some(ref sess) = active_session {
                            if sess.guest_invite_id.as_deref() == Some(invite_id.trim()) {
                                info!(
                                    invite_id = %invite_id,
                                    session_id = %sess.session_id,
                                    "Owner revoked active guest session"
                                );
                                let _ = pool.publish_payload_to(
                                    &sess.peer_pubkey,
                                    &SignalPayload::Disconnect {
                                        v: 1,
                                        session_id: sess.session_id.clone(),
                                        reason: Some("revoked".to_string()),
                                        ts: now_unix_ms(),
                                    },
                                    vec![],
                                );
                                sess.notify_guest_ended_once("revoked");
                                sess.close().await;
                                active_session = None;
                                terminated_active = true;
                                service::write_status(cfg_path, false, last_ssh.as_deref());
                                publish_presence(&pool, &cfg, false, &virtual_displays);
                            }
                        }
                        if !terminated_active {
                            if removed_pending {
                                info!(invite_id = %invite_id, "Owner revoked pending guest invite");
                            }
                            let _ = pool.publish_payload(
                                &SignalPayload::GuestInviteStatus {
                                    v: 1,
                                    invite_id,
                                    status: "revoked".to_string(),
                                    session_id: None,
                                    guest_pubkey: None,
                                    ts: now_unix_ms(),
                                },
                                vec![],
                            );
                        }
                    }
                    SignalPayload::ConnectOffer {
                        session_id,
                        sdp,
                        client_nonce,
                        display_index,
                        max_fps,
                        max_bitrate_kbps,
                        invite_id,
                        invite_secret,
                        create_virtual_display,
                        ..
                    } => {
                        service::write_status(cfg_path, active_session.is_some(), last_ssh.as_deref());
                        let (view_only, claimed_invite_id) = if inbound.is_owner {
                            info!(
                                session_id = %session_id,
                                display_index,
                                max_fps,
                                max_bitrate_kbps,
                                create_virtual = create_virtual_display.is_some(),
                                "Accepted verified owner connect-offer"
                            );
                            (false, None)
                        } else {
                            let inv_id = invite_id.as_deref().unwrap_or("");
                            let inv_sec = invite_secret.as_deref().unwrap_or("");
                            match guest_invites.claim_atomic(inv_id, inv_sec, now_unix_ms()) {
                                Ok(inv) => {
                                    info!(
                                        session_id = %session_id,
                                        invite_id = %inv.invite_id,
                                        guest = %inbound.sender_pubkey,
                                        view_only = inv.view_only,
                                        "Claimed and burned single-use guest invite"
                                    );
                                    (inv.view_only, Some(inv.invite_id))
                                }
                                Err(reason) => {
                                    warn!(
                                        session_id = %session_id,
                                        guest = %inbound.sender_pubkey,
                                        reason,
                                        "Rejected non-owner connect-offer"
                                    );
                                    let _ = pool.publish_payload_to(
                                        &inbound.sender_pubkey,
                                        &SignalPayload::Disconnect {
                                            v: 1,
                                            session_id,
                                            reason: Some(reason.to_string()),
                                            ts: now_unix_ms(),
                                        },
                                        vec![],
                                    );
                                    continue;
                                }
                            }
                        };

                        // Close any previous active session (and tear down its virtual displays)
                        // BEFORE creating a new virtual display for this incoming connect-offer.
                        if let Some(prev) = active_session.take() {
                            if !prev.peer_pubkey.eq_ignore_ascii_case(&inbound.sender_pubkey) {
                                let _ = pool.publish_payload_to(
                                    &prev.peer_pubkey,
                                    &SignalPayload::Disconnect {
                                        v: 1,
                                        session_id: prev.session_id.clone(),
                                        reason: Some("replaced".to_string()),
                                        ts: now_unix_ms(),
                                    },
                                    vec![],
                                );
                            }
                            prev.notify_guest_ended_once("ended");
                            prev.close().await;
                        }

                        let mut effective_display_index = display_index;
                        let mut created_virtual_for_offer = false;
                        if inbound.is_owner {
                            if let Some(spec) = create_virtual_display {
                                let mgr = Arc::clone(&virtual_displays);
                                let created = tokio::task::spawn_blocking(move || {
                                    let mut guard =
                                        mgr.lock().unwrap_or_else(|e| e.into_inner());
                                    let res = guard.create(
                                        spec.width,
                                        spec.height,
                                        spec.name.as_deref(),
                                        spec.hi_dpi.unwrap_or(false),
                                    );
                                    let snap = guard.snapshot();
                                    let all = list_displays_tagged(Some(&snap));
                                    (res, all)
                                })
                                .await;

                                match created {
                                    Ok((Ok(handle), all)) => {
                                        created_virtual_for_offer = true;
                                        effective_display_index = all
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
                                            .unwrap_or(display_index);
                                        info!(
                                            session_id = %session_id,
                                            display_index = effective_display_index,
                                            "Starting owner session directly on newly created virtual extended display"
                                        );
                                    }
                                    Ok((Err(err), all)) => {
                                        warn!(
                                            session_id = %session_id,
                                            error = %err,
                                            "Failed to create requested virtual display on connect-offer; using fallback display"
                                        );
                                        if let Some(existing_vdisp_idx) = all
                                            .iter()
                                            .rposition(|d| d.info.is_virtual == Some(true))
                                        {
                                            effective_display_index = existing_vdisp_idx;
                                        }
                                    }
                                    Err(err) => {
                                        warn!(
                                            session_id = %session_id,
                                            error = %err,
                                            "Virtual display creation task failed on connect-offer"
                                        );
                                    }
                                }
                            }
                        }

                        match ActiveRtcSession::accept_offer(OfferParams {
                            session_id: session_id.clone(),
                            peer_pubkey: inbound.sender_pubkey.clone(),
                            offer_sdp: sdp,
                            client_nonce,
                            display_index: effective_display_index,
                            max_fps,
                            max_bitrate_kbps,
                            conversation_key: inbound.conversation_key,
                            ice_servers: cfg.ice_servers.clone(),
                            signal_pool: pool.clone(),
                            view_only,
                            guest_invite_id: claimed_invite_id.clone(),
                            virtual_displays: Arc::clone(&virtual_displays),
                            displays_changed_tx: displays_changed_tx.clone(),
                        })
                        .await
                        {
                            Ok(sess) => {
                                if let Some(ref inv_id) = sess.guest_invite_id {
                                    let _ = pool.publish_payload(
                                        &SignalPayload::GuestInviteStatus {
                                            v: 1,
                                            invite_id: inv_id.clone(),
                                            status: "claimed".to_string(),
                                            session_id: Some(sess.session_id.clone()),
                                            guest_pubkey: Some(sess.peer_pubkey.clone()),
                                            ts: now_unix_ms(),
                                        },
                                        vec![],
                                    );
                                }
                                active_session = Some(sess);
                                service::write_status(cfg_path, true, last_ssh.as_deref());
                                publish_presence(&pool, &cfg, true, &virtual_displays);
                            }
                            Err(err) => {
                                warn!(session_id = %session_id, error = %err, "Failed to establish WebRTC session");
                                if created_virtual_for_offer {
                                    let mgr = Arc::clone(&virtual_displays);
                                    let _ = tokio::task::spawn_blocking(move || {
                                        mgr.lock()
                                            .unwrap_or_else(|e| e.into_inner())
                                            .remove_all();
                                        std::thread::sleep(Duration::from_millis(120));
                                    })
                                    .await;
                                }
                                let _ = pool.publish_payload_to(
                                    &inbound.sender_pubkey,
                                    &SignalPayload::Disconnect {
                                        v: 1,
                                        session_id: session_id.clone(),
                                        reason: Some(err.to_string()),
                                        ts: now_unix_ms(),
                                    },
                                    vec![],
                                );
                                if let Some(inv_id) = claimed_invite_id {
                                    let _ = pool.publish_payload(
                                        &SignalPayload::GuestInviteStatus {
                                            v: 1,
                                            invite_id: inv_id,
                                            status: "ended".to_string(),
                                            session_id: Some(session_id),
                                            guest_pubkey: Some(inbound.sender_pubkey),
                                            ts: now_unix_ms(),
                                        },
                                        vec![],
                                    );
                                }
                                service::write_status(cfg_path, false, last_ssh.as_deref());
                                publish_presence(&pool, &cfg, false, &virtual_displays);
                            }
                        }
                    }
                    SignalPayload::Ice { session_id, candidates, .. } => {
                        if let Some(ref sess) = active_session {
                            if sess.session_id == session_id
                                && inbound.sender_pubkey.eq_ignore_ascii_case(&sess.peer_pubkey)
                            {
                                sess.add_ice_candidates(candidates).await;
                            }
                        }
                    }
                    SignalPayload::Disconnect { session_id, reason, .. } => {
                        let is_wildcard = inbound.is_owner && session_id.trim() == "*";
                        if let Some(ref sess) = active_session {
                            if should_accept_disconnect_signal(
                                &sess.session_id,
                                &sess.peer_pubkey,
                                &session_id,
                                &inbound.sender_pubkey,
                                inbound.is_owner,
                            ) {
                                info!(
                                    session_id = %sess.session_id,
                                    requested_session_id = %session_id,
                                    by_owner = inbound.is_owner,
                                    wildcard = is_wildcard,
                                    reason = ?reason,
                                    "Disconnected active session"
                                );
                                let forward_to_peer = inbound.is_owner
                                    && (is_wildcard
                                        || !sess.peer_pubkey.eq_ignore_ascii_case(&cfg.owner_pubkey));
                                if forward_to_peer {
                                    let disconnect_payload = SignalPayload::Disconnect {
                                        v: 1,
                                        session_id: sess.session_id.clone(),
                                        reason: reason.or_else(|| {
                                            Some(if is_wildcard {
                                                "owner-ended-locally".to_string()
                                            } else {
                                                "owner-disconnect".to_string()
                                            })
                                        }),
                                        ts: now_unix_ms(),
                                    };
                                    if sess.peer_pubkey.eq_ignore_ascii_case(&cfg.owner_pubkey) {
                                        let _ = pool.publish_payload(&disconnect_payload, vec![]);
                                    } else {
                                        let _ = pool.publish_payload_to(
                                            &sess.peer_pubkey,
                                            &disconnect_payload,
                                            vec![],
                                        );
                                    }
                                }
                                sess.notify_guest_ended_once("ended");
                                sess.close().await;
                                active_session = None;
                                service::write_status(cfg_path, false, last_ssh.as_deref());
                                publish_presence(&pool, &cfg, false, &virtual_displays);
                            }
                        } else if is_wildcard {
                            service::write_status(cfg_path, false, last_ssh.as_deref());
                            publish_presence(&pool, &cfg, false, &virtual_displays);
                        }
                    }
                    SignalPayload::UpdateHost {
                        request_id,
                        target_version,
                        ..
                    } => {
                        if !inbound.is_owner {
                            continue;
                        }
                        info!(
                            request_id = %request_id,
                            target_version = %target_version,
                            "Accepted verified owner remote update-host request"
                        );
                        let update_pool = pool.clone();
                        let update_cfg_path = cfg_path.to_path_buf();
                        let req_id = request_id.clone();
                        let tgt_ver = target_version.clone();
                        tokio::spawn(async move {
                            let emit_status = |phase: &str, message: Option<String>| {
                                let status_payload = SignalPayload::UpdateStatus {
                                    v: 1,
                                    request_id: req_id.clone(),
                                    phase: phase.to_string(),
                                    current_version: VERSION.to_string(),
                                    target_version: Some(tgt_ver.clone())
                                        .filter(|s| !s.trim().is_empty()),
                                    message,
                                    ts: now_unix_ms(),
                                };
                                if let Err(err) = update_pool.publish_payload(&status_payload, vec![]) {
                                    warn!(error = %err, phase, "Failed to publish update-status event");
                                }
                            };

                            let res = updater::perform_self_update(
                                &update_cfg_path,
                                Some(&tgt_ver),
                                true,
                                |phase, msg| {
                                    emit_status(phase, Some(msg));
                                },
                            )
                            .await;

                            match res {
                                Ok(updater::UpdateOutcome::UpToDate { current_version }) => {
                                    info!(version = %current_version, "Remote update check complete: already up to date");
                                }
                                Ok(updater::UpdateOutcome::Updated {
                                    previous_version,
                                    installed_version,
                                    method,
                                    ..
                                }) => {
                                    info!(
                                        previous = %previous_version,
                                        installed = ?installed_version,
                                        method,
                                        "Remote self-update staged; service restart initiated"
                                    );
                                }
                                Err(err) => {
                                    warn!(request_id = %req_id, error = %err, "Remote self-update failed");
                                    emit_status("error", Some(err.to_string()));
                                }
                            }
                        });
                    }
                    SignalPayload::Presence { .. }
                    | SignalPayload::SshEnrollment { .. }
                    | SignalPayload::SshAccess { .. }
                    | SignalPayload::SshBusy { .. }
                    | SignalPayload::SshAnswer { .. }
                    | SignalPayload::CloudAnswer { .. }
                    | SignalPayload::ConnectAnswer { .. }
                    | SignalPayload::UpdateStatus { .. }
                    | SignalPayload::GuestInviteAck { .. }
                    | SignalPayload::GuestInviteStatus { .. } => {}
                }
            }
        }
    }

    if let Some(sess) = active_session.take() {
        sess.notify_guest_ended_once("ended");
        sess.close().await;
    }
    service::write_daemon_status(cfg_path, false);
    virtual_displays
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove_all();
    #[cfg(unix)]
    ssh_sessions.shutdown().await;
    cloud_sessions.shutdown().await;
    // Ensure the previous relay subscriptions cannot survive a settings reload.
    relay_workers.shutdown().await;
    Ok(replacement)
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let default_level = if cli.verbose { "debug" } else { "info" };
    #[cfg(unix)]
    let quiet_client = !cli.verbose && matches!(cli.command.as_ref(),
        Some(Commands::SshProxy { .. } | Commands::SshEnroll { .. }));
    #[cfg(not(unix))]
    let quiet_client = false;
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| if quiet_client {
            EnvFilter::new("error")
        } else {
            EnvFilter::new(format!("aggregate_host={default_level},warn"))
        });
    tracing_subscriber::fmt().with_writer(std::io::stderr).with_env_filter(filter).init();

    let cfg_path = match cli.config {
        Some(p) => p,
        None => default_config_path()?,
    };

    match cli.command.unwrap_or(Commands::Run { tray: false }) {
        Commands::Setup {
            owner,
            name,
            pair_token,
            relays,
        } => {
            let cfg = HostConfig::setup_or_update(
                &cfg_path,
                &owner,
                name.as_deref(),
                pair_token.as_deref(),
                &relays,
            )?;
            println!("Aggregate host configured successfully.");
            println!("  Config:      {}", cfg_path.display());
            println!("  Device Name: {}", cfg.device_name);
            println!("  Host npub:   {}", cfg.host_npub()?);
            println!("  Owner npub:  {}", cfg.owner_npub()?);
            println!("  Relays:      {}", cfg.relays.join(", "));
            if cfg.pair_token.is_some() {
                println!("  Pair Proof:  enabled (auto-pair with active Aggregate tab)");
            }
            service::print_os_permission_hint();
            Ok(())
        }
        Commands::Run { tray: show_tray } => {
            let cfg = HostConfig::load(&cfg_path)?;
            if show_tray {
                tray::run(cfg, cfg_path).await
            } else {
                run_daemon(cfg, &cfg_path, None).await.map(|_| ())
            }
        }
        #[cfg(unix)]
        Commands::SshHostKey => ssh::print_host_key(&cfg_path),
        #[cfg(unix)]
        action @ (Commands::SshEnable | Commands::SshDisable) => {
            let enable = matches!(action, Commands::SshEnable);
            let mut cfg = HostConfig::load(&cfg_path)?;
            if enable {
                anyhow::ensure!(cfg.ssh.is_none(), "SSH already enabled");
                ssh::enable(&mut cfg, &cfg_path)?;
            } else {
                cfg.ssh = None;
            }
            cfg.save(&cfg_path)?;
            println!(
                "SSH {} in configuration. Restart Aggregate Host to apply.",
                if enable { "enabled" } else { "disabled" }
            );
            if enable {
                ssh::print_host_key(&cfg_path)?;
            }
            Ok(())
        }
        #[cfg(unix)]
        Commands::SshEnroll {
            host,
            alias,
            fingerprint,
            file_store,
            relays,
        } => ssh::enroll(&cfg_path, host, alias, fingerprint, file_store, relays).await,
        #[cfg(unix)]
        Commands::SshProxy { host } => ssh::proxy(host).await,
        Commands::InstallService => {
            let _ = HostConfig::load(&cfg_path)?;
            let msg = service::install_service(&cfg_path)?;
            println!("{msg}");
            service::print_os_permission_hint();
            Ok(())
        }
        Commands::RestartService => {
            let msg = service::restart_service()?;
            println!("{msg}");
            Ok(())
        }
        Commands::UninstallService => {
            let msg = service::uninstall_service()?;
            println!("{msg}");
            Ok(())
        }
        Commands::RequestPermissions { no_open, in_bundle } => {
            #[cfg(target_os = "macos")]
            {
                if !in_bundle && !service::is_running_inside_macos_bundle() {
                    service::relaunch_request_permissions_in_bundle(no_open)?;
                    let bundle = service::macos_app_bundle_path()?;
                    println!("Triggered macOS permission registration via {}.", bundle.display());
                    println!("  1. Enable 'Aggregate Host' in Screen & System Audio Recording");
                    println!("     (or click '+' and choose {}).", bundle.display());
                    println!("  2. Enable 'Aggregate Host' in Accessibility.");
                    println!("  3. Run `aggregate-host restart-service` once after toggling Screen Recording ON so macOS applies the permission.");
                    return Ok(());
                }
            }
            #[cfg(not(target_os = "macos"))]
            let _ = in_bundle;

            let (screen_ok, ax_ok) = service::request_os_permissions(!no_open)?;
            println!(
                "Screen Recording: {}",
                if screen_ok { "Granted" } else { "Not granted" }
            );
            println!(
                "Accessibility:    {}",
                if ax_ok { "Granted" } else { "Not granted" }
            );
            if !screen_ok || !ax_ok {
                service::print_os_permission_hint();
            }
            Ok(())
        }
        Commands::Status => {
            println!("Aggregate Host v{VERSION}");
            println!("  Config path: {}", cfg_path.display());
            println!("  Service:     {}", service::service_status());
            let live_daemon = service::read_live_daemon_permission_status(&cfg_path);
            if let Some(ref live) = live_daemon {
                if let Some(client) = &live.ssh_client {
                    println!("  SSH client:  {client}");
                }
                println!(
                    "  Desktop:     {} (daemon pid {})",
                    if live.active_session {
                        "Active remote session"
                    } else {
                        "Idle"
                    },
                    live.pid
                );
            } else {
                println!("  Session:     No running daemon detected");
            }
            println!("  Tip:         Run 'aggregate-host disconnect' anytime to end an active remote session locally.");
            println!(
                "  Virtual Mon: {}",
                if virtual_display::is_supported() {
                    "Supported (up to 2 extended displays)"
                } else {
                    "Not available on this display session"
                }
            );
            #[cfg(target_os = "macos")]
            {
                if let Ok(bundle) = service::macos_app_bundle_path() {
                    println!(
                        "  App Bundle:  {} ({})",
                        bundle.display(),
                        if bundle.exists() { "present" } else { "not installed" }
                    );
                }
                if let Some(signing) = service::macos_bundle_signing_summary() {
                    println!("  Signing:     {signing}");
                }
                if let Some(ref live) = live_daemon {
                    println!(
                        "  Screen Rec:  {} (daemon pid {})",
                        if live.screen_recording { "Granted" } else { "Not granted" },
                        live.pid
                    );
                    println!(
                        "  Accessibil.: {} (daemon pid {})",
                        if live.accessibility { "Granted" } else { "Not granted" },
                        live.pid
                    );
                } else {
                    let (screen_ok, ax_ok) = service::check_os_permissions();
                    println!(
                        "  Screen Rec:  {} (current shell)",
                        if screen_ok { "Granted" } else { "Not granted" }
                    );
                    println!(
                        "  Accessibil.: {} (current shell)",
                        if ax_ok { "Granted" } else { "Not granted" }
                    );
                }
            }
            match HostConfig::load(&cfg_path) {
                Ok(cfg) => {
                    println!("  Device Name: {}", cfg.device_name);
                    println!("  Device ID:   {}", cfg.device_id);
                    println!("  Host npub:   {}", cfg.host_npub()?);
                    println!("  Owner npub:  {}", cfg.owner_npub()?);
                    #[cfg(unix)]
                    println!(
                        "  SSH config:  {}",
                        if cfg.ssh.is_some() {
                            "Enabled"
                        } else {
                            "Disabled"
                        }
                    );
                    println!("  Relays:      {}", cfg.relays.join(", "));
                    println!(
                        "  Cloud limit: {} bytes (0 disables hosting)",
                        cfg.cloud.quota_bytes
                    );
                    println!(
                        "  Cloud path:  {}",
                        cfg.cloud
                            .directory(&cfg_path)
                            .join(&cfg.owner_pubkey)
                            .display()
                    );
                    let displays = list_display_infos();
                    println!("  Displays:    {}", displays.len());
                    for d in displays {
                        println!(
                            "    - [{}] {} ({}x{}){}",
                            d.id,
                            d.name,
                            d.width,
                            d.height,
                            if d.is_primary { " [primary]" } else { "" }
                        );
                    }
                }
                Err(_) => {
                    println!("  Status:      Not configured yet (run `aggregate-host setup --owner <npub>`)");
                }
            }
            Ok(())
        }
        Commands::Disconnect => {
            match service::trigger_local_disconnect(&cfg_path)? {
                Some(pid) => {
                    println!(
                        "Sent local disconnect request to aggregate-host daemon (pid {pid}). Any active remote session will end immediately."
                    );
                }
                None => {
                    println!(
                        "Wrote local disconnect request ({}). No running aggregate-host daemon was detected via daemon-status.json.",
                        service::disconnect_request_path(&cfg_path).display()
                    );
                }
            }
            Ok(())
        }
        Commands::Update { target_version } => {
            let outcome = updater::perform_self_update(
                &cfg_path,
                target_version.as_deref(),
                false,
                |phase, msg| {
                    println!("[{phase}] {msg}");
                },
            )
            .await?;
            match outcome {
                updater::UpdateOutcome::UpToDate { current_version } => {
                    println!("Aggregate Host v{current_version} is already up to date.");
                }
                updater::UpdateOutcome::Updated {
                    previous_version,
                    installed_version,
                    binary_path,
                    method,
                } => {
                    let next = installed_version.as_deref().unwrap_or("latest");
                    println!(
                        "Updated Aggregate Host from v{previous_version} to v{next} via {method} ({}) and restarted the background service.",
                        binary_path.display()
                    );
                }
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guest_invite_store_enforces_single_active_link_burn_expiry_and_revocation() {
        let mut store = GuestInviteStore::default();
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let secret_hash = sha256_hex_lowercase(secret.as_bytes());
        let invite_id = secret_hash[..16].to_string();

        // Insert valid invite
        let replaced = store
            .insert(
                invite_id.clone(),
                secret_hash.clone(),
                2_000,
                true,
                Some("Support".to_string()),
                1_000,
            )
            .expect("valid invite should register");
        assert!(replaced.is_empty());
        assert_eq!(store.pending.len(), 1);

        // Wrong secret fails without burning
        assert_eq!(
            store.claim_atomic(&invite_id, "deadbeef", 1_500).unwrap_err(),
            "invite-invalid"
        );

        // Valid secret (even with whitespace / uppercase) claims and atomically burns
        let claimed = store
            .claim_atomic(&invite_id, &format!("  {}  ", secret.to_ascii_uppercase()), 1_500)
            .expect("valid secret should claim invite");
        assert!(claimed.view_only);
        assert_eq!(claimed.invite_id, invite_id);

        // Second claim with same secret MUST fail (strict single-use!)
        assert_eq!(
            store.claim_atomic(&invite_id, secret, 1_501).unwrap_err(),
            "invite-invalid"
        );

        // Expired invite reports `invite-expired` and removes itself
        store
            .insert(invite_id.clone(), secret_hash.clone(), 2_000, false, None, 1_000)
            .unwrap();
        assert_eq!(
            store.claim_atomic(&invite_id, secret, 2_001).unwrap_err(),
            "invite-expired"
        );
        assert_eq!(
            store.claim_atomic(&invite_id, secret, 2_002).unwrap_err(),
            "invite-invalid"
        );

        // Revoked invite cannot be claimed
        store
            .insert(invite_id.clone(), secret_hash.clone(), 5_000, false, None, 1_000)
            .unwrap();
        assert!(store.revoke(&invite_id));
        assert_eq!(
            store.claim_atomic(&invite_id, secret, 1_500).unwrap_err(),
            "invite-invalid"
        );

        // Strictly 1 active link per host: inserting a second invite immediately kills/evicts the first
        let secret2 = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
        let secret_hash2 = sha256_hex_lowercase(secret2.as_bytes());
        let invite_id2 = secret_hash2[..16].to_string();

        let rep1 = store
            .insert(invite_id.clone(), secret_hash.clone(), 9_000, false, None, 1_000)
            .unwrap();
        assert!(rep1.is_empty());
        assert_eq!(store.pending.len(), 1);

        // Invalid insert (bad hash or past expiry) must NOT evict existing active invite
        assert!(store
            .insert("bad-inv".to_string(), "not-hex".to_string(), 9_000, false, None, 1_000)
            .is_err());
        assert_eq!(store.pending.len(), 1);

        let rep2 = store
            .insert(invite_id2.clone(), secret_hash2, 9_000, true, None, 1_000)
            .unwrap();
        assert_eq!(rep2, vec![invite_id.clone()]);
        assert_eq!(store.pending.len(), 1);

        // First invite is now dead; second invite works and burns on claim
        assert_eq!(
            store.claim_atomic(&invite_id, secret, 1_500).unwrap_err(),
            "invite-invalid"
        );
        let claimed2 = store
            .claim_atomic(&invite_id2, secret2, 1_500)
            .expect("second invite should be active");
        assert!(claimed2.view_only);
        assert_eq!(claimed2.invite_id, invite_id2);
        assert!(store.pending.is_empty());
    }

    #[test]
    fn disconnect_signal_accepts_owner_wildcard_and_blocks_non_owner_wildcard() {
        let active_sid = "sess-123";
        let guest_pk = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let owner_pk = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let stranger_pk = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

        // Owner wildcard terminates any active session (control, view-only, or guest)
        assert!(should_accept_disconnect_signal(
            active_sid, guest_pk, "*", owner_pk, true
        ));
        assert!(should_accept_disconnect_signal(
            active_sid, owner_pk, " * ", owner_pk, true
        ));
        // Non-owner / guest CANNOT use wildcard
        assert!(!should_accept_disconnect_signal(
            active_sid, guest_pk, "*", guest_pk, false
        ));
        // Active guest peer CAN disconnect its own exact session
        assert!(should_accept_disconnect_signal(
            active_sid, guest_pk, active_sid, guest_pk, false
        ));
        // Wrong session id or unauthorized stranger is rejected
        assert!(!should_accept_disconnect_signal(
            active_sid, guest_pk, "other-sess", guest_pk, false
        ));
        assert!(!should_accept_disconnect_signal(
            active_sid, guest_pk, active_sid, stranger_pk, false
        ));
    }

    #[test]
    fn virtual_display_manager_remove_all_is_idempotent() {
        let mut mgr = VirtualDisplayManager::default();
        mgr.remove_all();
        mgr.remove_all();
        let snap = mgr.snapshot();
        assert!(snap.native_ids.is_empty());
        assert!(snap.names.is_empty());
        assert!(snap.regions.is_empty());
    }
}
