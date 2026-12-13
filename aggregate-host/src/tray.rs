//! The host owns the tray, not the web client. The tray is optional and has
//! no control socket, HTTP endpoint, or access to remote signaling commands.
use crate::cloud::CloudConfig;
use crate::config::{normalize_relays, HostConfig};
use anyhow::{bail, Context, Result};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

mod dialogs;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(any(target_os = "macos", target_os = "windows"))]
mod native;

const TITLE: &str = "Aggregate Host";

pub(crate) enum LocalControl {
    Disconnect,
    Reload(Box<HostConfig>),
}

#[derive(Clone, Copy)]
enum Action {
    Status,
    Rename,
    Relays,
    Cloud,
    #[cfg(unix)]
    Ssh,
    Disconnect,
    OpenClient,
}

const ACTIONS: &[(Action, &str)] = &[
    (Action::Status, "Host Status…"),
    (Action::Rename, "Change Device Name…"),
    (Action::Relays, "Change Signaling Relays…"),
    (Action::Cloud, "Cloud Storage…"),
    #[cfg(unix)]
    (Action::Ssh, "SSH Access…"),
    (Action::Disconnect, "Disconnect Remote Session…"),
    (Action::OpenClient, "Open Agnostr"),
];

#[derive(Clone)]
struct Controller {
    path: PathBuf,
    controls: mpsc::Sender<LocalControl>,
    dialog: Arc<Mutex<()>>,
}

impl Controller {
    fn activate(&self, action: Action) {
        let this = self.clone();
        // Native menus and the D-Bus event dispatcher must remain responsive
        // while an OS dialog is open. Never queue multiple dialogs.
        if let Err(err) = std::thread::Builder::new()
            .name("aggregate-host-settings".into())
            .spawn(move || {
                let Ok(_dialog) = this.dialog.try_lock() else {
                    return;
                };
                if let Err(err) = this.perform(action) {
                    tracing::warn!(%err, "Aggregate tray action failed");
                    let _ = dialogs::alert(
                        "Unable to complete that action. See the Aggregate Host log.",
                    );
                }
            })
        {
            tracing::warn!(%err, "Could not start Aggregate tray action");
        }
    }

    fn perform(&self, action: Action) -> Result<()> {
        match action {
            Action::OpenClient => dialogs::open_client(),
            Action::Disconnect => {
                if dialogs::confirm(
                    "Disconnect the current remote session? The host will remain available.",
                )? {
                    self.controls
                        .try_send(LocalControl::Disconnect)
                        .map_err(|_| anyhow::anyhow!("Host is not ready to disconnect"))?;
                }
                Ok(())
            }
            #[cfg(unix)]
            Action::Ssh => {
                let before = HostConfig::load(&self.path)?;
                let enable = before.ssh.is_none();
                let message = if enable {
                    "Enable SSH? Your Agnostr owner can approve computers for full terminal access as this user. Aggregate Host will reconnect and end active sessions."
                } else {
                    "Disable SSH and revoke all approved computers? Aggregate Host will reconnect and end active sessions."
                };
                if !dialogs::confirm(message)? {
                    return Ok(());
                }
                let mut cfg = HostConfig::load(&self.path)?;
                if cfg.host_pubkey != before.host_pubkey
                    || cfg.owner_pubkey != before.owner_pubkey
                    || cfg.ssh != before.ssh
                {
                    bail!("Host or SSH settings changed");
                }
                if enable {
                    crate::ssh::enable(&mut cfg, &self.path)?;
                } else {
                    cfg.ssh = None;
                }
                let slot = self
                    .controls
                    .try_reserve()
                    .context("Host is not ready to apply settings")?;
                cfg.save(&self.path)?;
                slot.send(LocalControl::Reload(Box::new(cfg)));
                Ok(())
            }
            Action::Status => {
                let cfg = HostConfig::load(&self.path)?;
                let session = match crate::service::read_daemon_status(&self.path)
                    .filter(|s| s.pid == std::process::id())
                {
                    Some(s) if s.ssh_client.is_some() && s.active_session => {
                        "SSH and remote desktop active"
                    }
                    Some(s) if s.ssh_client.is_some() => "SSH session active",
                    Some(s) if s.active_session => "Remote desktop active",
                    Some(_) => "No remote session",
                    None => "Starting up",
                };
                let message = format!(
                    "{}\n{}\n{} signaling relay(s)\nAggregate Host v{}",
                    cfg.device_name,
                    session,
                    cfg.relays.len(),
                    crate::VERSION
                );
                #[cfg(target_os = "macos")]
                let message = {
                    let (screen, accessibility) = crate::service::check_os_permissions();
                    format!(
                        "{message}\n\nScreen Recording: {}\nAccessibility: {}",
                        if screen { "Allowed" } else { "Not allowed" },
                        if accessibility {
                            "Allowed"
                        } else {
                            "Not allowed"
                        }
                    )
                };
                dialogs::alert(&message)
            }
            Action::Rename | Action::Relays | Action::Cloud => {
                let before = HostConfig::load(&self.path)?;
                let edit = match action {
                    Action::Rename => dialogs::input("Device name shown in Agnostr:", &before.device_name)?
                        .map(|text| device_name(&text).map(Edit::Name)).transpose()?,
                    Action::Relays => dialogs::input(
                        "Enter ws:// or wss:// relay URLs separated by commas. Leave blank to use the default relays.",
                        &before.relays.join(", "),
                    )?.map(|text| relay_list(&text).map(Edit::Relays)).transpose()?,
                    Action::Cloud => cloud_settings(&before.cloud)?.map(Edit::Cloud),
                    _ => unreachable!(),
                };
                let Some(edit) = edit else { return Ok(()) };
                if !edit.changes(&before) {
                    return Ok(());
                }
                if !dialogs::confirm(
                    "Save and reconnect Aggregate Host? This ends remote sessions and stops current cloud transfers.",
                )? {
                    return Ok(());
                }
                // Reload under the dialog lock just before saving. Do not reuse
                // a copy of the host identity from before the user opened it.
                let mut cfg = HostConfig::load(&self.path)?;
                if cfg.device_id != before.device_id
                    || cfg.host_pubkey != before.host_pubkey
                    || cfg.owner_pubkey != before.owner_pubkey
                {
                    bail!("Host identity changed while editing settings");
                }
                if edit.field_changed(&before, &cfg) {
                    bail!("The same setting changed while this dialog was open");
                }
                edit.apply(&mut cfg);
                let slot = self
                    .controls
                    .try_reserve()
                    .context("Host is not ready to apply settings")?;
                cfg.save(&self.path)?;
                slot.send(LocalControl::Reload(Box::new(cfg)));
                Ok(())
            }
        }
    }
}

#[derive(Debug, PartialEq)]
enum Edit {
    Name(String),
    Relays(Vec<String>),
    Cloud(CloudConfig),
}

impl Edit {
    fn changes(&self, cfg: &HostConfig) -> bool {
        match self {
            Self::Name(name) => *name != cfg.device_name,
            Self::Relays(relays) => *relays != cfg.relays,
            Self::Cloud(cloud) => *cloud != cfg.cloud,
        }
    }
    fn field_changed(&self, a: &HostConfig, b: &HostConfig) -> bool {
        match self {
            Self::Name(_) => a.device_name != b.device_name,
            Self::Relays(_) => a.relays != b.relays,
            Self::Cloud(_) => a.cloud != b.cloud,
        }
    }
    fn apply(self, cfg: &mut HostConfig) {
        match self {
            Self::Name(name) => cfg.device_name = name,
            Self::Relays(relays) => cfg.relays = relays,
            Self::Cloud(cloud) => cfg.cloud = cloud,
        }
    }
}

fn cloud_settings(current: &CloudConfig) -> Result<Option<CloudConfig>> {
    const GIB: f64 = (1u64 << 30) as f64;
    let Some(input) = dialogs::input(
        "Storage limit in GiB for encrypted files and shared downloads. Enter 0 to disable hosting and keep existing data.",
        &(current.quota_bytes as f64 / GIB).to_string(),
    )? else { return Ok(None) };
    let bytes = input.trim().parse::<f64>().unwrap_or(f64::NAN) * GIB;
    if !(0.0..(1u64 << 53) as f64).contains(&bytes) || (bytes > 0.0 && bytes < 1.0) {
        dialogs::alert("Enter a storage limit in GiB, such as 10 or 0.5.")?;
        return Ok(None);
    }
    let mut next = current.clone();
    next.quota_bytes = bytes.round() as u64;
    if next.quota_bytes > 0 {
        let Some(folder) = dialogs::input(
            "Enter the full path to an existing private folder on this computer. Leave blank to use the default folder beside config.toml.",
            current.directory.as_deref().and_then(Path::to_str).unwrap_or(""),
        )? else { return Ok(None) };
        next.directory = (!folder.trim().is_empty()).then(|| PathBuf::from(folder.trim()));
        if next
            .directory
            .as_ref()
            .is_some_and(|path| !path.is_absolute() || !path.is_dir())
        {
            dialogs::alert("The cloud folder must exist. Use its full path.")?;
            return Ok(None);
        }
        if next.directory != current.directory && !dialogs::confirm(
            "Switch storage folders? Existing data stays in the old folder and will be unavailable until you switch back or move it while the host is stopped.",
        )? {
            return Ok(None);
        }
    }
    Ok(Some(next))
}

fn device_name(raw: &str) -> Result<String> {
    let name = raw.trim();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
        bail!("Device name must be 1–64 printable characters");
    }
    Ok(name.to_owned())
}

fn relay_list(raw: &str) -> Result<Vec<String>> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(normalize_relays(&[]));
    }
    let parts: Vec<_> = raw.split(',').map(str::trim).collect();
    if parts.len() > 16 {
        bail!("Use at most 16 relays")
    }
    for part in parts {
        use tokio_tungstenite::tungstenite::http::Uri;
        let uri: Uri = part.parse().context("Invalid signaling relay URL")?;
        if !matches!(uri.scheme_str(), Some("ws" | "wss"))
            || !uri.host().is_some_and(|host| !host.is_empty())
            || uri.authority().is_some_and(|a| a.as_str().contains('@'))
            || part.contains('#')
        {
            bail!("Use ws:// or wss:// relay URLs without credentials or fragments");
        }
    }
    Ok(normalize_relays(&[raw.to_string()]))
}

async fn supervise(
    mut cfg: HostConfig,
    path: &Path,
    mut rx: mpsc::Receiver<LocalControl>,
) -> Result<()> {
    while let Some(next) = crate::run_daemon(cfg, path, Some(&mut rx)).await? {
        cfg = *next;
    }
    Ok(())
}

pub async fn run(cfg: HostConfig, path: PathBuf) -> Result<()> {
    let (tx, rx) = mpsc::channel(4);
    let controller = Controller {
        path: path.clone(),
        controls: tx,
        dialog: Arc::new(Mutex::new(())),
    };
    #[cfg(target_os = "linux")]
    {
        // D-Bus session unavailable or unsupported desktop: still run the host.
        // D-Bus registration cannot block relay startup.
        let daemon = supervise(cfg, &path, rx);
        tokio::pin!(daemon);
        tokio::select! {
            r = &mut daemon => r,
            _ = linux::show(controller) => daemon.await,
        }
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        native::show(controller, cfg, path, rx).await
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        drop(controller);
        tracing::warn!("Tray not supported on this desktop");
        supervise(cfg, &path, rx).await
    }
}

const ICON_SIZE: usize = 24;

// A simple screen + stand, with a transparent background. Black for macOS's
// template renderer; a high-contrast blue fill on other desktops.
fn icon_pixels(template: bool) -> Vec<u8> {
    let mut pixels = vec![0; ICON_SIZE * ICON_SIZE * 4];
    for y in 0..ICON_SIZE {
        for x in 0..ICON_SIZE {
            let screen = (3..21).contains(&x)
                && (4..16).contains(&y)
                && (x <= 4 || x >= 19 || y <= 5 || y >= 14);
            let stand = ((10..14).contains(&x) && (16..19).contains(&y))
                || ((7..17).contains(&x) && (19..21).contains(&y));
            if screen || stand {
                let v = if template {
                    [0, 0, 0, 255]
                } else {
                    [70, 143, 255, 255]
                };
                let i = (y * ICON_SIZE + x) * 4;
                pixels[i..i + 4].copy_from_slice(&v);
            }
        }
    }
    pixels
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_rejects_invalid_names_and_relays() {
        assert_eq!(device_name(" Office Mac ").unwrap(), "Office Mac");
        assert!(device_name("bad\nname").is_err());
        assert!(device_name(&"x".repeat(65)).is_err());
        assert!(device_name("").is_err());
        assert!(relay_list("wss://").is_err());
        assert!(relay_list("https://example.com").is_err());
        assert!(relay_list("wss://hello:pw@example.com").is_err());
        assert!(relay_list("wss://example.com/#secret").is_err());
        assert!(relay_list("wss://example.com, rubbish").is_err());
        assert_eq!(
            relay_list("wss://a.test, wss://A.test/, ws://localhost:9000").unwrap(),
            vec!["wss://a.test", "ws://localhost:9000"]
        );
        assert_eq!(relay_list("").unwrap(), normalize_relays(&[]));
    }

    #[tokio::test]
    async fn applying_tray_settings_replaces_relay_worker_without_restarting_app() {
        use futures_util::StreamExt;
        use std::time::Duration;
        use tokio::net::{TcpListener, TcpStream};
        use tokio_tungstenite::{accept_async, WebSocketStream};

        async fn ready(listener: &TcpListener) -> WebSocketStream<TcpStream> {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut relay = accept_async(tcp).await.unwrap();
            let sub = relay.next().await.unwrap().unwrap().into_text().unwrap();
            assert!(sub.starts_with("[\"REQ\","));
            let presence = relay.next().await.unwrap().unwrap().into_text().unwrap();
            assert!(presence.starts_with("[\"EVENT\","));
            relay
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        let key = crate::crypto::generate_secret_key_hex();
        let owner = crate::crypto::pubkey_hex_from_secret(&key).unwrap();
        let old = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let new = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cfg = HostConfig::setup_or_update(
            &path,
            &owner,
            Some("Before"),
            None,
            &[format!("ws://{}", old.local_addr().unwrap())],
        )
        .unwrap();
        let mut edited = cfg.clone();
        Edit::Name("After".into()).apply(&mut edited);
        Edit::Relays(vec![format!("ws://{}", new.local_addr().unwrap())]).apply(&mut edited);
        let (tx, rx) = mpsc::channel(4);
        let daemon_path = path.clone();
        let supervisor = tokio::spawn(async move { supervise(cfg, &daemon_path, rx).await });
        let limit = Duration::from_secs(10);
        let mut old_relay = tokio::time::timeout(limit, ready(&old)).await.unwrap();
        edited.save(&path).unwrap();
        tx.send(LocalControl::Reload(Box::new(edited)))
            .await
            .ok()
            .expect("supervisor accepting controls");
        let mut new_relay = tokio::time::timeout(limit, ready(&new)).await.unwrap();
        let old_read = tokio::time::timeout(limit, old_relay.next()).await.unwrap();
        assert!(
            old_read.is_none()
                || old_read.is_some_and(|m| m.is_err() || m.is_ok_and(|m| m.is_close()))
        );
        let status = crate::service::read_daemon_status(&path).unwrap();
        assert_eq!(status.pid, std::process::id());
        assert_eq!(HostConfig::load(&path).unwrap().device_name, "After");

        // Dropping the tray transport must not tear down the connection.
        drop(tx);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), new_relay.next())
                .await
                .is_err()
        );
        assert!(!supervisor.is_finished());
        supervisor.abort();
        let _ = supervisor.await;
    }

    #[test]
    fn tray_edit_preserves_host_identity_and_unspecified_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        let key = crate::crypto::generate_secret_key_hex();
        let owner = crate::crypto::pubkey_hex_from_secret(&key).unwrap();
        let cfg = HostConfig::setup_or_update(
            &path,
            &owner,
            Some("Old"),
            Some("0123456789abcdef0123456789abcdef"),
            &[],
        )
        .unwrap();
        let mut edited = cfg.clone();
        Edit::Name("New".into()).apply(&mut edited);
        Edit::Relays(vec!["wss://new.example".into()]).apply(&mut edited);
        edited.save(&path).unwrap();
        let actual = HostConfig::load(&path).unwrap();
        assert_eq!(actual.device_name, "New");
        assert_eq!(actual.relays, vec!["wss://new.example"]);
        assert_eq!(actual.host_pubkey, cfg.host_pubkey);
        assert_eq!(actual.host_secret_key, cfg.host_secret_key);
        assert_eq!(actual.owner_pubkey, cfg.owner_pubkey);
        assert_eq!(actual.device_id, cfg.device_id);
        assert_eq!(actual.pair_token, cfg.pair_token);
        assert_eq!(actual.ice_servers, cfg.ice_servers);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
}
