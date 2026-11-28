use anyhow::{anyhow, Context, Result};
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(target_os = "macos")]
const MACOS_LABEL: &str = "com.agnostr.aggregate-host";

#[cfg(target_os = "linux")]
const LINUX_UNIT: &str = "aggregate-host.service";

#[cfg(target_os = "windows")]
const WINDOWS_TASK: &str = "AgnostrAggregateHost";

pub fn current_exe_path() -> Result<PathBuf> {
    std::env::current_exe().context("Unable to determine current aggregate-host executable path")
}

pub fn print_os_permission_hint() {
    match std::env::consts::OS {
        "macos" => {
            println!("\nmacOS Permissions Required:");
            println!("  1. System Settings -> Privacy & Security -> Screen & System Audio Recording -> allow aggregate-host");
            println!("  2. System Settings -> Privacy & Security -> Accessibility -> allow aggregate-host");
        }
        "linux" => {
            println!("\nLinux Desktop Notes:");
            println!("  - On X11, screen capture & input injection work out of the box.");
            println!("  - On Wayland, approve the xdg-desktop-portal prompt on first connect.");
        }
        "windows" => {
            println!("\nWindows Notes:");
            println!("  - Allow aggregate-host through Windows Defender Firewall if prompted for peer-to-peer WebRTC.");
        }
        _ => {}
    }
}

#[cfg(target_os = "macos")]
fn macos_plist_path() -> Result<PathBuf> {
    let home = dirs::home_dir().ok_or_else(|| anyhow!("Unable to resolve home directory"))?;
    Ok(home
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{MACOS_LABEL}.plist")))
}

#[cfg(target_os = "macos")]
fn xml_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(target_os = "macos")]
pub fn install_service(config_path: &Path) -> Result<String> {
    let exe = current_exe_path()?;
    let plist_path = macos_plist_path()?;
    let home = dirs::home_dir().ok_or_else(|| anyhow!("Unable to resolve home directory"))?;
    let log_dir = home.join("Library").join("Logs");
    std::fs::create_dir_all(&log_dir)?;
    if let Some(parent) = plist_path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    let log_path = log_dir.join("aggregate-host.log");
    let plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>run</string>
    <string>--config</string>
    <string>{cfg}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{log}</string>
  <key>StandardErrorPath</key>
  <string>{log}</string>
</dict>
</plist>
"#,
        label = MACOS_LABEL,
        exe = xml_escape(&exe.display().to_string()),
        cfg = xml_escape(&config_path.display().to_string()),
        log = xml_escape(&log_path.display().to_string()),
    );

    std::fs::write(&plist_path, plist)
        .with_context(|| format!("Failed to write LaunchAgent plist {}", plist_path.display()))?;

    let uid = Command::new("id")
        .arg("-u")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    if !uid.is_empty() {
        let domain = format!("gui/{uid}");
        let _ = Command::new("launchctl")
            .args(["bootout", &domain, &plist_path.display().to_string()])
            .status();
        let boot = Command::new("launchctl")
            .args(["bootstrap", &domain, &plist_path.display().to_string()])
            .status();
        if boot.map(|s| !s.success()).unwrap_or(true) {
            let _ = Command::new("launchctl")
                .args(["load", "-w", &plist_path.display().to_string()])
                .status();
        }
    }

    Ok(format!("Installed macOS LaunchAgent at {}", plist_path.display()))
}

#[cfg(target_os = "macos")]
pub fn uninstall_service() -> Result<String> {
    let plist_path = macos_plist_path()?;
    let uid = Command::new("id")
        .arg("-u")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if !uid.is_empty() {
        let domain = format!("gui/{uid}");
        let _ = Command::new("launchctl")
            .args(["bootout", &domain, &plist_path.display().to_string()])
            .status();
    }
    let _ = Command::new("launchctl")
        .args(["unload", "-w", &plist_path.display().to_string()])
        .status();
    if plist_path.exists() {
        std::fs::remove_file(&plist_path)?;
    }
    Ok(format!("Removed macOS LaunchAgent {}", plist_path.display()))
}

#[cfg(target_os = "macos")]
pub fn service_status() -> String {
    match macos_plist_path() {
        Ok(path) if path.exists() => {
            let out = Command::new("launchctl").args(["list", MACOS_LABEL]).status();
            if out.map(|s| s.success()).unwrap_or(false) {
                format!("Installed & loaded ({})", path.display())
            } else {
                format!("Installed, not currently running ({})", path.display())
            }
        }
        _ => "Not installed".to_string(),
    }
}

#[cfg(target_os = "linux")]
fn linux_unit_path() -> Result<PathBuf> {
    let cfg_dir = dirs::config_dir().ok_or_else(|| anyhow!("Unable to resolve ~/.config"))?;
    Ok(cfg_dir.join("systemd").join("user").join(LINUX_UNIT))
}

#[cfg(target_os = "linux")]
pub fn install_service(config_path: &Path) -> Result<String> {
    let exe = current_exe_path()?;
    let unit_path = linux_unit_path()?;
    if let Some(parent) = unit_path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    let unit = format!(
        r#"[Unit]
Description=Agnostr Aggregate P2P Remote Desktop Host
After=graphical-session.target network-online.target

[Service]
ExecStart="{exe}" run --config "{cfg}"
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
"#,
        exe = exe.display(),
        cfg = config_path.display(),
    );

    std::fs::write(&unit_path, unit)
        .with_context(|| format!("Failed to write systemd unit {}", unit_path.display()))?;

    let _ = Command::new("systemctl")
        .args(["--user", "daemon-reload"])
        .status();
    let _ = Command::new("systemctl")
        .args(["--user", "enable", "--now", LINUX_UNIT])
        .status();

    Ok(format!("Installed systemd user service at {}", unit_path.display()))
}

#[cfg(target_os = "linux")]
pub fn uninstall_service() -> Result<String> {
    let unit_path = linux_unit_path()?;
    let _ = Command::new("systemctl")
        .args(["--user", "disable", "--now", LINUX_UNIT])
        .status();
    if unit_path.exists() {
        std::fs::remove_file(&unit_path)?;
    }
    let _ = Command::new("systemctl")
        .args(["--user", "daemon-reload"])
        .status();
    Ok(format!("Removed systemd user service {}", unit_path.display()))
}

#[cfg(target_os = "linux")]
pub fn service_status() -> String {
    match linux_unit_path() {
        Ok(path) if path.exists() => {
            let active = Command::new("systemctl")
                .args(["--user", "is-active", "--quiet", LINUX_UNIT])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if active {
                format!("Installed & active ({})", path.display())
            } else {
                format!("Installed, inactive ({})", path.display())
            }
        }
        _ => "Not installed".to_string(),
    }
}

#[cfg(target_os = "windows")]
pub fn install_service(config_path: &Path) -> Result<String> {
    let exe = current_exe_path()?;
    let cmd = format!("\"{}\" run --config \"{}\"", exe.display(), config_path.display());
    let status = Command::new("schtasks")
        .args(["/Create", "/F", "/SC", "ONLOGON", "/TN", WINDOWS_TASK, "/TR", &cmd])
        .status()
        .context("Failed to execute schtasks")?;
    if !status.success() {
        return Err(anyhow!("schtasks /Create failed with status {status}"));
    }
    let _ = Command::new("schtasks")
        .args(["/Run", "/TN", WINDOWS_TASK])
        .status();
    Ok(format!("Registered Windows logon task {WINDOWS_TASK}"))
}

#[cfg(target_os = "windows")]
pub fn uninstall_service() -> Result<String> {
    let _ = Command::new("schtasks")
        .args(["/End", "/TN", WINDOWS_TASK])
        .status();
    let _ = Command::new("schtasks")
        .args(["/Delete", "/F", "/TN", WINDOWS_TASK])
        .status();
    Ok(format!("Removed Windows logon task {WINDOWS_TASK}"))
}

#[cfg(target_os = "windows")]
pub fn service_status() -> String {
    let ok = Command::new("schtasks")
        .args(["/Query", "/TN", WINDOWS_TASK])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if ok {
        format!("Registered task ({WINDOWS_TASK})")
    } else {
        "Not installed".to_string()
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
pub fn install_service(_config_path: &Path) -> Result<String> {
    Err(anyhow!("Background service installation is not supported on this OS"))
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
pub fn uninstall_service() -> Result<String> {
    Err(anyhow!("Background service uninstallation is not supported on this OS"))
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
pub fn service_status() -> String {
    "Unsupported OS".to_string()
}
