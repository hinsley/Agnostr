mod capture;
mod config;
mod crypto;
mod input;
mod nostr_signal;
mod rtc;
mod service;
mod updater;

use anyhow::Result;
use clap::{Parser, Subcommand};
use std::path::PathBuf;
use std::time::Duration;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

use crate::capture::list_display_infos;
use crate::config::{default_config_path, HostConfig};
use crate::crypto::{compute_pair_proof, nip44_conversation_key};
use crate::nostr_signal::{now_unix_ms, NostrSignalPool, SignalPayload};
use crate::rtc::{ActiveRtcSession, OfferParams};

const VERSION: &str = env!("CARGO_PKG_VERSION");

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
    Run,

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

fn build_presence_payload(cfg: &HostConfig, busy: bool) -> SignalPayload {
    let pair_proof = cfg
        .pair_token
        .as_deref()
        .map(|token| compute_pair_proof(token, &cfg.host_pubkey));
    SignalPayload::Presence {
        v: 1,
        device_id: cfg.device_id.clone(),
        name: cfg.device_name.clone(),
        os: current_os_name().to_string(),
        arch: std::env::consts::ARCH.to_string(),
        version: VERSION.to_string(),
        displays: list_display_infos(),
        capabilities: vec![
            "video".to_string(),
            "input".to_string(),
            "clipboard".to_string(),
            "multi-display".to_string(),
            "remote-update".to_string(),
        ],
        busy,
        pair_proof,
        ts: now_unix_ms(),
    }
}

fn publish_presence(pool: &NostrSignalPool, cfg: &HostConfig, busy: bool) {
    let payload = build_presence_payload(cfg, busy);
    let extra_tags = vec![vec!["d".to_string(), cfg.device_id.clone()]];
    if let Err(err) = pool.publish_payload(&payload, extra_tags) {
        warn!(error = %err, "Failed to publish Aggregate presence");
    }
}

async fn run_daemon(cfg: HostConfig, cfg_path: &std::path::Path) -> Result<()> {
    service::write_daemon_permission_status(cfg_path);
    let conversation_key = nip44_conversation_key(&cfg.host_secret_key, &cfg.owner_pubkey)?;
    info!(
        device = %cfg.device_name,
        host_npub = %cfg.host_npub().unwrap_or_else(|_| cfg.host_pubkey.clone()),
        owner_npub = %cfg.owner_npub().unwrap_or_else(|_| cfg.owner_pubkey.clone()),
        relays = cfg.relays.len(),
        "Starting Agnostr Aggregate host daemon"
    );

    let (pool, mut inbound_rx) = NostrSignalPool::start(
        cfg.relays.clone(),
        cfg.host_secret_key.clone(),
        cfg.host_pubkey.clone(),
        cfg.owner_pubkey.clone(),
        conversation_key,
    );

    // Give relays a brief moment to complete WebSocket handshake before first presence
    tokio::time::sleep(Duration::from_millis(800)).await;
    publish_presence(&pool, &cfg, false);

    let mut presence_tick = tokio::time::interval(Duration::from_secs(25));
    presence_tick.tick().await;

    let mut active_session: Option<ActiveRtcSession> = None;

    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                info!("Received shutdown signal, closing Aggregate host");
                break;
            }
            _ = presence_tick.tick() => {
                service::write_daemon_permission_status(cfg_path);
                if let Some(ref sess) = active_session {
                    if !sess.is_alive() {
                        sess.close().await;
                        active_session = None;
                    }
                }
                publish_presence(&pool, &cfg, active_session.is_some());
            }
            incoming = inbound_rx.recv() => {
                let Some(payload) = incoming else { break };
                match payload {
                    SignalPayload::PingHosts { .. } => {
                        let busy = active_session.as_ref().map(|s| s.is_alive()).unwrap_or(false);
                        publish_presence(&pool, &cfg, busy);
                    }
                    SignalPayload::ConnectOffer {
                        session_id,
                        sdp,
                        client_nonce,
                        display_index,
                        max_fps,
                        max_bitrate_kbps,
                        ..
                    } => {
                        service::write_daemon_permission_status(cfg_path);
                        info!(session_id = %session_id, display_index, max_fps, max_bitrate_kbps, "Accepted verified owner connect-offer");
                        if let Some(prev) = active_session.take() {
                            prev.close().await;
                        }
                        match ActiveRtcSession::accept_offer(OfferParams {
                            session_id: session_id.clone(),
                            offer_sdp: sdp,
                            client_nonce,
                            display_index,
                            max_fps,
                            max_bitrate_kbps,
                            conversation_key,
                            ice_servers: cfg.ice_servers.clone(),
                            signal_pool: pool.clone(),
                        })
                        .await
                        {
                            Ok(sess) => {
                                active_session = Some(sess);
                                publish_presence(&pool, &cfg, true);
                            }
                            Err(err) => {
                                warn!(session_id = %session_id, error = %err, "Failed to establish WebRTC session");
                                let _ = pool.publish_payload(
                                    &SignalPayload::Disconnect {
                                        v: 1,
                                        session_id,
                                        reason: Some(err.to_string()),
                                        ts: now_unix_ms(),
                                    },
                                    vec![],
                                );
                                publish_presence(&pool, &cfg, false);
                            }
                        }
                    }
                    SignalPayload::Ice { session_id, candidates, .. } => {
                        if let Some(ref sess) = active_session {
                            if sess.session_id == session_id {
                                sess.add_ice_candidates(candidates).await;
                            }
                        }
                    }
                    SignalPayload::Disconnect { session_id, reason, .. } => {
                        if let Some(ref sess) = active_session {
                            if sess.session_id == session_id {
                                info!(session_id = %session_id, reason = ?reason, "Owner disconnected session");
                                sess.close().await;
                                active_session = None;
                                publish_presence(&pool, &cfg, false);
                            }
                        }
                    }
                    SignalPayload::UpdateHost {
                        request_id,
                        target_version,
                        ..
                    } => {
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
                    | SignalPayload::ConnectAnswer { .. }
                    | SignalPayload::UpdateStatus { .. } => {}
                }
            }
        }
    }

    if let Some(sess) = active_session.take() {
        sess.close().await;
    }
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let default_level = if cli.verbose { "debug" } else { "info" };
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new(format!("aggregate_host={default_level},warn")));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let cfg_path = match cli.config {
        Some(p) => p,
        None => default_config_path()?,
    };

    match cli.command.unwrap_or(Commands::Run) {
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
        Commands::Run => {
            let cfg = HostConfig::load(&cfg_path)?;
            run_daemon(cfg, &cfg_path).await
        }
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
            #[cfg(target_os = "macos")]
            {
                if let Ok(bundle) = service::macos_app_bundle_path() {
                    println!(
                        "  App Bundle:  {} ({})",
                        bundle.display(),
                        if bundle.exists() { "present" } else { "not installed" }
                    );
                }
                if let Some(live) = service::read_live_daemon_permission_status(&cfg_path) {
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
                    println!("  Relays:      {}", cfg.relays.join(", "));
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
