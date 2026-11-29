use anyhow::{anyhow, Context, Result};
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(target_os = "macos")]
const MACOS_LABEL: &str = "com.agnostr.aggregate-host";

#[cfg(target_os = "macos")]
const MACOS_APP_BUNDLE_NAME: &str = "Aggregate Host.app";

#[cfg(target_os = "macos")]
const MACOS_BUNDLE_EXEC_NAME: &str = "aggregate-host";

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
            println!("\nmacOS Permissions (Aggregate Host.app):");
            println!("  App bundle: ~/Applications/Aggregate Host.app");
            println!("  1. System Settings -> Privacy & Security -> Screen & System Audio Recording -> enable Aggregate Host");
            println!("     (If not listed yet, click '+' and select ~/Applications/Aggregate Host.app)");
            println!("  2. System Settings -> Privacy & Security -> Accessibility -> enable Aggregate Host");
            println!("  3. Run `aggregate-host request-permissions` anytime to re-trigger macOS prompts,");
            println!("     then run `aggregate-host install-service` once to restart with your new permissions.");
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
mod macos_tcc {
    use std::ffi::c_void;
    use std::ptr;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        static kAXTrustedCheckOptionPrompt: *const c_void;
        fn AXIsProcessTrusted() -> u8;
        fn AXIsProcessTrustedWithOptions(options: *const c_void) -> u8;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFBooleanTrue: *const c_void;
        static kCFTypeDictionaryKeyCallBacks: u8;
        static kCFTypeDictionaryValueCallBacks: u8;
        fn CFDictionaryCreate(
            allocator: *const c_void,
            keys: *const *const c_void,
            values: *const *const c_void,
            num_values: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> *const c_void;
        fn CFRelease(cf: *const c_void);
    }

    pub fn preflight() -> (bool, bool) {
        // SAFETY: Standard macOS read-only TCC preflight APIs taking no pointers.
        unsafe { (CGPreflightScreenCaptureAccess(), AXIsProcessTrusted() != 0) }
    }

    pub fn request_screen_capture() -> bool {
        // SAFETY: Standard macOS TCC API taking no pointers.
        unsafe { CGRequestScreenCaptureAccess() }
    }

    pub fn request_prompts() -> (bool, bool) {
        // SAFETY: Standard macOS TCC APIs; CFDictionary is created with valid CF static
        // callbacks and released immediately after AXIsProcessTrustedWithOptions returns.
        unsafe {
            let mut screen_granted = CGPreflightScreenCaptureAccess();
            if !screen_granted {
                screen_granted = CGRequestScreenCaptureAccess();
            }

            let mut ax_granted = AXIsProcessTrusted() != 0;
            if !ax_granted {
                let keys = [kAXTrustedCheckOptionPrompt];
                let values = [kCFBooleanTrue];
                let dict = CFDictionaryCreate(
                    ptr::null(),
                    keys.as_ptr(),
                    values.as_ptr(),
                    1,
                    ptr::addr_of!(kCFTypeDictionaryKeyCallBacks).cast::<c_void>(),
                    ptr::addr_of!(kCFTypeDictionaryValueCallBacks).cast::<c_void>(),
                );
                if !dict.is_null() {
                    ax_granted = AXIsProcessTrustedWithOptions(dict) != 0;
                    CFRelease(dict);
                } else {
                    ax_granted = AXIsProcessTrusted() != 0;
                }
            }

            (screen_granted, ax_granted)
        }
    }
}

/// Checks OS screen recording & accessibility permissions.
/// Returns `(screen_recording_granted, accessibility_granted)`.
#[cfg(target_os = "macos")]
pub fn check_os_permissions() -> (bool, bool) {
    macos_tcc::preflight()
}

#[cfg(not(target_os = "macos"))]
#[allow(dead_code)]
pub fn check_os_permissions() -> (bool, bool) {
    (true, true)
}

/// Triggers the native OS Screen Recording permission prompt once (macOS `CGRequestScreenCaptureAccess`).
#[cfg(target_os = "macos")]
pub fn request_screen_capture_permission() -> bool {
    macos_tcc::request_screen_capture()
}

#[cfg(not(target_os = "macos"))]
#[allow(dead_code)]
pub fn request_screen_capture_permission() -> bool {
    true
}

/// Triggers native OS permission registration prompts (and optionally opens System Settings).
/// Returns `(screen_recording_granted, accessibility_granted)`.
#[cfg(target_os = "macos")]
pub fn request_os_permissions(open_settings: bool) -> Result<(bool, bool)> {
    let (screen_ok, ax_ok) = macos_tcc::request_prompts();
    if open_settings {
        if !screen_ok {
            let _ = Command::new("open")
                .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
                .status();
        } else if !ax_ok {
            let _ = Command::new("open")
                .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
                .status();
        }
    }
    Ok((screen_ok, ax_ok))
}

#[cfg(not(target_os = "macos"))]
pub fn request_os_permissions(_open_settings: bool) -> Result<(bool, bool)> {
    Ok((true, true))
}

#[cfg(any(target_os = "macos", test))]
fn xml_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(any(target_os = "macos", test))]
fn build_macos_app_info_plist(version: &str) -> String {
    let safe_ver = xml_escape(version);
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>com.agnostr.aggregate-host</string>
  <key>CFBundleName</key>
  <string>Aggregate Host</string>
  <key>CFBundleDisplayName</key>
  <string>Aggregate Host</string>
  <key>CFBundleExecutable</key>
  <string>aggregate-host</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>{ver}</string>
  <key>CFBundleVersion</key>
  <string>{ver}</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSScreenCaptureUsageDescription</key>
  <string>Aggregate Host captures your screen to stream end-to-end encrypted peer-to-peer remote desktop sessions exclusively to your authorized Nostr identity.</string>
  <key>NSAccessibilityUsageDescription</key>
  <string>Aggregate Host uses Accessibility access to inject mouse and keyboard input from your authorized peer-to-peer remote desktop sessions.</string>
</dict>
</plist>
"#,
        ver = safe_ver,
    )
}

#[cfg(target_os = "macos")]
pub fn macos_app_bundle_path() -> Result<PathBuf> {
    let home = dirs::home_dir().ok_or_else(|| anyhow!("Unable to resolve home directory"))?;
    Ok(home.join("Applications").join(MACOS_APP_BUNDLE_NAME))
}

#[cfg(target_os = "macos")]
pub fn macos_bundle_executable_path(bundle_root: &Path) -> PathBuf {
    bundle_root
        .join("Contents")
        .join("MacOS")
        .join(MACOS_BUNDLE_EXEC_NAME)
}

#[cfg(target_os = "macos")]
pub fn is_running_inside_macos_bundle() -> bool {
    let Ok(cur) = current_exe_path() else {
        return false;
    };
    let Ok(bundle) = macos_app_bundle_path() else {
        return false;
    };
    let target = macos_bundle_executable_path(&bundle);
    match (std::fs::canonicalize(&cur), std::fs::canonicalize(&target)) {
        (Ok(a), Ok(b)) => a == b,
        _ => cur == target,
    }
}

/// Creates or updates `~/Applications/Aggregate Host.app` and ad-hoc signs it so macOS TCC
/// displays "Aggregate Host" cleanly in Screen Recording and Accessibility System Settings.
/// Returns the bundle root path (`~/Applications/Aggregate Host.app`).
#[cfg(target_os = "macos")]
pub fn ensure_macos_app_bundle(source_exe: &Path) -> Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;

    let bundle_root = macos_app_bundle_path()?;
    let contents_dir = bundle_root.join("Contents");
    let macos_dir = contents_dir.join("MacOS");
    std::fs::create_dir_all(&macos_dir)
        .with_context(|| format!("Failed to create app bundle dir {}", macos_dir.display()))?;

    let dest_exe = macos_bundle_executable_path(&bundle_root);
    let same_file = match (std::fs::canonicalize(source_exe), std::fs::canonicalize(&dest_exe)) {
        (Ok(a), Ok(b)) => a == b,
        _ => source_exe == dest_exe,
    };

    if !same_file {
        let tmp_exe = macos_dir.join(format!("{MACOS_BUNDLE_EXEC_NAME}.tmp"));
        std::fs::copy(source_exe, &tmp_exe).with_context(|| {
            format!(
                "Failed to copy {} into app bundle at {}",
                source_exe.display(),
                tmp_exe.display()
            )
        })?;
        std::fs::set_permissions(&tmp_exe, std::fs::Permissions::from_mode(0o755))?;
        std::fs::rename(&tmp_exe, &dest_exe)?;
    }

    let info_plist_path = contents_dir.join("Info.plist");
    let plist_body = build_macos_app_info_plist(env!("CARGO_PKG_VERSION"));
    std::fs::write(&info_plist_path, plist_body).with_context(|| {
        format!("Failed to write bundle Info.plist {}", info_plist_path.display())
    })?;

    match Command::new("codesign")
        .args(["--force", "--deep", "--sign", "-"])
        .arg(&bundle_root)
        .output()
    {
        Ok(out) if !out.status.success() => {
            tracing::warn!(
                stderr = %String::from_utf8_lossy(&out.stderr).trim(),
                "codesign ad-hoc signing returned non-zero status; continuing"
            );
        }
        Err(err) => {
            tracing::warn!(error = %err, "codesign unavailable; continuing without ad-hoc signature");
        }
        Ok(_) => {}
    }

    Ok(bundle_root)
}

#[cfg(target_os = "macos")]
pub fn relaunch_request_permissions_in_bundle(no_open: bool) -> Result<()> {
    let exe = current_exe_path()?;
    let bundle_root = ensure_macos_app_bundle(&exe)?;
    let mut cmd = Command::new("open");
    cmd.args(["-W", "-n", "-a"])
        .arg(&bundle_root)
        .args(["--args", "request-permissions", "--in-bundle"]);
    if no_open {
        cmd.arg("--no-open");
    }
    let status = cmd
        .status()
        .with_context(|| format!("Failed to launch {}", bundle_root.display()))?;
    if !status.success() {
        return Err(anyhow!(
            "Launching {} for TCC registration exited with status {status}",
            bundle_root.display()
        ));
    }
    Ok(())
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
pub fn install_service(config_path: &Path) -> Result<String> {
    let source_exe = current_exe_path()?;
    let bundle_root = ensure_macos_app_bundle(&source_exe)?;
    let bundle_exe = macos_bundle_executable_path(&bundle_root);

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
        exe = xml_escape(&bundle_exe.display().to_string()),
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

    Ok(format!(
        "Installed macOS LaunchAgent ({}) using app bundle {}",
        plist_path.display(),
        bundle_root.display()
    ))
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

    let mut removed_bundle = false;
    if let Ok(bundle_root) = macos_app_bundle_path() {
        if bundle_root.exists() {
            let _ = std::fs::remove_dir_all(&bundle_root);
            removed_bundle = true;
        }
    }

    if removed_bundle {
        Ok(format!(
            "Removed macOS LaunchAgent ({}) and ~/Applications/{MACOS_APP_BUNDLE_NAME}",
            plist_path.display()
        ))
    } else {
        Ok(format!("Removed macOS LaunchAgent {}", plist_path.display()))
    }
}

#[cfg(target_os = "macos")]
pub fn service_status() -> String {
    match macos_plist_path() {
        Ok(path) if path.exists() => {
            let out = Command::new("launchctl").args(["list", MACOS_LABEL]).output();
            if out.map(|o| o.status.success()).unwrap_or(false) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_info_plist_contains_required_tcc_keys() {
        let plist = build_macos_app_info_plist("0.1.0");
        assert!(plist.contains("<string>com.agnostr.aggregate-host</string>"));
        assert!(plist.contains("<string>Aggregate Host</string>"));
        assert!(plist.contains("<string>aggregate-host</string>"));
        assert!(plist.contains("<key>LSUIElement</key>"));
        assert!(plist.contains("<key>NSScreenCaptureUsageDescription</key>"));
        assert!(plist.contains("<key>NSAccessibilityUsageDescription</key>"));
    }
}
