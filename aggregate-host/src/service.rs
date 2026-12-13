use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
#[cfg(any(target_os = "macos", test))]
use sha2::{Digest, Sha256};
#[cfg(any(target_os = "macos", test))]
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(any(target_os = "macos", test))]
const MACOS_LABEL: &str = "com.agnostr.aggregate-host";

#[cfg(target_os = "macos")]
const MACOS_APP_BUNDLE_NAME: &str = "Aggregate Host.app";

#[cfg(target_os = "macos")]
const MACOS_BUNDLE_EXEC_NAME: &str = "aggregate-host";

#[cfg(any(target_os = "macos", test))]
const MACOS_LOCAL_SIGNER_CN: &str = "Agnostr";

#[cfg(target_os = "macos")]
const MACOS_LOCAL_SIGNER_SUBJ: &str = "/CN=Agnostr/O=Agnostr";

#[cfg(target_os = "macos")]
const MACOS_CODESIGN_IDENTITY_ENV: &str = "AGGREGATE_CODESIGN_IDENTITY";

#[cfg(target_os = "macos")]
const MACOS_CODESIGN_IDENTITY_FILE: &str = "codesign-identity.txt";

#[cfg(target_os = "linux")]
const LINUX_UNIT: &str = "aggregate-host.service";

#[cfg(target_os = "windows")]
const WINDOWS_TASK: &str = "AgnostrAggregateHost";

#[cfg(target_os = "windows")]
const WINDOWS_STARTUP_VBS_NAME: &str = "AgnostrAggregateHost.vbs";

#[cfg(target_os = "windows")]
const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(target_os = "windows")]
const WINDOWS_DETACHED_PROCESS: u32 = 0x0000_0008;

pub fn current_exe_path() -> Result<PathBuf> {
    std::env::current_exe().context("Unable to determine current aggregate-host executable path")
}

pub fn print_os_permission_hint() {
    match std::env::consts::OS {
        "macos" => {
            println!("\nmacOS Permissions (Aggregate Host.app):");
            println!("  App bundle: ~/Applications/Aggregate Host.app");
            #[cfg(target_os = "macos")]
            if let Some(signing) = macos_bundle_signing_summary() {
                println!("  Signing:    {signing}");
            }
            println!("  1. System Settings -> Privacy & Security -> Screen & System Audio Recording -> enable Aggregate Host");
            println!("     (If not listed yet, click '+' and select ~/Applications/Aggregate Host.app)");
            println!("  2. System Settings -> Privacy & Security -> Accessibility -> enable Aggregate Host");
            println!("  3. Run `aggregate-host request-permissions` anytime to re-trigger macOS prompts,");
            println!("     then run `aggregate-host restart-service` once to restart with your new permissions.");
            println!("  4. Aggregate Host.app uses a stable certificate-pinned signature so permissions persist across updates.");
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DaemonPermissionStatus {
    pub pid: u32,
    pub screen_recording: bool,
    pub accessibility: bool,
    #[serde(default)]
    pub active_session: bool,
    #[serde(default)]
    pub ssh_client: Option<String>,
    pub updated_at: i64,
}

fn daemon_status_path(config_path: &Path) -> PathBuf {
    config_path
        .parent()
        .map(|p| p.join("daemon-status.json"))
        .unwrap_or_else(|| PathBuf::from("daemon-status.json"))
}

pub fn disconnect_request_path(config_path: &Path) -> PathBuf {
    config_path
        .parent()
        .map(|p| p.join("disconnect.req"))
        .unwrap_or_else(|| PathBuf::from("disconnect.req"))
}

pub fn write_daemon_status(config_path: &Path, active_session: bool) {
    write_status(config_path, active_session, None)
}

pub fn write_status(config_path: &Path, active_session: bool, client: Option<&str>) {
    let (screen_recording, accessibility) = check_os_permissions();
    let updated_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let status = DaemonPermissionStatus {
        pid: std::process::id(),
        screen_recording,
        accessibility,
        active_session,
        ssh_client: client.map(str::to_owned),
        updated_at,
    };
    let path = daemon_status_path(config_path);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(&status) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

#[cfg(test)]
pub fn write_daemon_permission_status(config_path: &Path) {
    write_daemon_status(config_path, false);
}

/// Writes `disconnect.req` beside `config.toml` and, if a live daemon PID is recorded in
/// `daemon-status.json`, sends `SIGUSR1` on Unix so the daemon terminates any active remote
/// session immediately. Returns `Ok(Some(pid))` if a live daemon was detected.
pub fn trigger_local_disconnect(config_path: &Path) -> Result<Option<u32>> {
    let req_path = disconnect_request_path(config_path);
    if let Some(parent) = req_path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("Failed to create config dir {}", parent.display()))?;
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    std::fs::write(&req_path, format!("{ts}\n"))
        .with_context(|| format!("Failed to write disconnect trigger {}", req_path.display()))?;

    if let Some(live) = read_live_daemon_permission_status(config_path) {
        #[cfg(unix)]
        {
            let _ = Command::new("kill")
                .args(["-USR1", &live.pid.to_string()])
                .status();
        }
        return Ok(Some(live.pid));
    }
    Ok(None)
}

/// Consumes and deletes a pending local `disconnect.req` trigger file if present.
pub fn consume_local_disconnect_request(config_path: &Path) -> bool {
    let req_path = disconnect_request_path(config_path);
    if req_path.exists() {
        let _ = std::fs::remove_file(&req_path);
        true
    } else {
        false
    }
}

#[cfg(unix)]
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    Command::new("kill")
        .args(["-0", &pid.to_string()])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(windows)]
fn is_pid_alive(pid: u32) -> bool {
    use std::os::windows::process::CommandExt;

    if pid == 0 {
        return false;
    }
    Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH"])
        .creation_flags(WINDOWS_CREATE_NO_WINDOW)
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
        .unwrap_or(false)
}

#[cfg(not(any(unix, windows)))]
fn is_pid_alive(_pid: u32) -> bool {
    false
}

#[allow(dead_code)]
pub fn read_daemon_status(config_path: &Path) -> Option<DaemonPermissionStatus> {
    let raw = std::fs::read_to_string(daemon_status_path(config_path)).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn read_live_daemon_permission_status(config_path: &Path) -> Option<DaemonPermissionStatus> {
    let status = read_daemon_status(config_path)?;
    if is_pid_alive(status.pid) {
        Some(status)
    } else {
        None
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

#[cfg(any(target_os = "macos", test))]
fn file_sha256_hex(path: &Path) -> Result<String> {
    let mut file = std::fs::File::open(path)
        .with_context(|| format!("Failed to open {} for SHA-256", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

#[cfg(target_os = "macos")]
fn bundle_source_stamp_path() -> Option<PathBuf> {
    crate::config::default_config_dir()
        .ok()
        .map(|d| d.join("bundle-source.sha256"))
}

#[cfg(target_os = "macos")]
fn codesign_identity_pin_path() -> Option<PathBuf> {
    crate::config::default_config_dir()
        .ok()
        .map(|d| d.join(MACOS_CODESIGN_IDENTITY_FILE))
}

#[cfg(any(target_os = "macos", test))]
fn normalize_sha1_hex(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() == 40 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(trimmed.to_ascii_uppercase())
    } else {
        None
    }
}

#[cfg(any(target_os = "macos", test))]
fn parse_openssl_sha1_fingerprint(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        let Some((_, rhs)) = line.split_once('=') else {
            continue;
        };
        let compact: String = rhs
            .chars()
            .filter(|c| !matches!(c, ':' | ' ' | '\t' | '\r' | '\n'))
            .collect();
        if let Some(sha1) = normalize_sha1_hex(&compact) {
            return Some(sha1);
        }
    }
    None
}

#[cfg(any(target_os = "macos", test))]
fn parse_security_find_identity_entries(stdout: &str) -> Vec<(String, String)> {
    let mut entries = Vec::new();
    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        let Some((idx_str, rest)) = line.split_once(')') else {
            continue;
        };
        if idx_str.is_empty() || !idx_str.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let rest = rest.trim_start();
        let mut parts = rest.splitn(2, char::is_whitespace);
        let Some(hash_token) = parts.next() else {
            continue;
        };
        let Some(sha1) = normalize_sha1_hex(hash_token) else {
            continue;
        };
        let after_hash = parts.next().unwrap_or("").trim_start();
        let Some(after_open_quote) = after_hash.strip_prefix('"') else {
            continue;
        };
        let Some((name, trailing)) = after_open_quote.split_once('"') else {
            continue;
        };
        // Skip explicitly expired or revoked signing identities.
        if trailing.contains("CSSMERR_TP_CERT_EXPIRED")
            || trailing.contains("CSSMERR_TP_CERT_REVOKED")
        {
            continue;
        }
        if !entries.iter().any(|(existing, _)| existing == &sha1) {
            entries.push((sha1, name.to_string()));
        }
    }
    entries
}

/// Parses `security find-identity` output and returns the 40-hex uppercase SHA-1 of the
/// dedicated local `"Agnostr"` code signing identity.
/// Personal Apple certificates (`Developer ID Application:` / `Apple Development:`) are
/// intentionally NEVER auto-selected so personal names never appear in macOS Login Items or
/// system notifications (users may still opt in explicitly via `AGGREGATE_CODESIGN_IDENTITY`).
#[cfg(any(target_os = "macos", test))]
fn parse_security_find_identity(stdout: &str) -> Option<String> {
    parse_security_find_identity_entries(stdout)
        .into_iter()
        .find(|(_, name)| name == MACOS_LOCAL_SIGNER_CN)
        .map(|(sha1, _)| sha1)
}

#[cfg(any(target_os = "macos", test))]
fn parse_security_find_certificate_sha1s(stdout: &str) -> Vec<String> {
    let mut hashes = Vec::new();
    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        let Some((prefix, value)) = line.split_once(':') else {
            continue;
        };
        if !prefix.trim().eq_ignore_ascii_case("SHA-1 hash") {
            continue;
        }
        if let Some(sha1) = normalize_sha1_hex(value) {
            if !hashes.iter().any(|existing| existing == &sha1) {
                hashes.push(sha1);
            }
        }
    }
    hashes
}

/// Parses `security find-certificate -a -Z -c "<cn>"` output and returns SHA-1 hashes whose
/// certificate block matches `expected_cn` exactly (avoiding substring collisions with older
/// cert names when attributes are present).
#[cfg(any(target_os = "macos", test))]
fn parse_security_find_certificate_sha1s_exact_cn(stdout: &str, expected_cn: &str) -> Vec<String> {
    let mut hashes: Vec<String> = Vec::new();
    let mut current_sha1: Option<String> = None;
    let mut saw_label = false;
    let mut matched_label = false;

    let flush = |sha1_opt: &mut Option<String>,
                 saw_lbl: &mut bool,
                 matched_lbl: &mut bool,
                 out: &mut Vec<String>| {
        if let Some(sha1) = sha1_opt.take() {
            if (!*saw_lbl || *matched_lbl) && !out.iter().any(|h| h == &sha1) {
                out.push(sha1);
            }
        }
        *saw_lbl = false;
        *matched_lbl = false;
    };

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if let Some((prefix, value)) = line.split_once(':') {
            if prefix.trim().eq_ignore_ascii_case("SHA-256 hash") && current_sha1.is_some() {
                flush(&mut current_sha1, &mut saw_label, &mut matched_label, &mut hashes);
                continue;
            }
            if prefix.trim().eq_ignore_ascii_case("SHA-1 hash") {
                if current_sha1.is_some() {
                    flush(&mut current_sha1, &mut saw_label, &mut matched_label, &mut hashes);
                }
                current_sha1 = normalize_sha1_hex(value);
                continue;
            }
        }
        if let Some(after_eq) = line
            .strip_prefix("\"labl\"<blob>=")
            .or_else(|| line.strip_prefix("\"alis\"<blob>="))
        {
            let trimmed_val = after_eq.trim();
            if let Some(inner) = trimmed_val.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
                saw_label = true;
                if inner == expected_cn {
                    matched_label = true;
                }
            }
        }
    }
    flush(&mut current_sha1, &mut saw_label, &mut matched_label, &mut hashes);
    hashes
}

#[cfg(any(target_os = "macos", test))]
fn build_stable_designated_requirement(sha1_hex: &str) -> String {
    let sha1_lower = sha1_hex.trim().to_ascii_lowercase();
    format!("=designated => identifier \"{MACOS_LABEL}\" and certificate leaf = H\"{sha1_lower}\"")
}

#[cfg(any(target_os = "macos", test))]
fn extract_stable_designated_requirement_leaf_sha1(codesign_dr_output: &str) -> Option<String> {
    let expected_ident = format!("identifier \"{MACOS_LABEL}\"");
    for line in codesign_dr_output.lines().map(str::trim) {
        if !line.starts_with("designated =>")
            || !line.contains(&expected_ident)
            || !line.contains("certificate leaf")
            || line.to_ascii_lowercase().contains("cdhash")
        {
            continue;
        }
        if let Some((_, after_leaf)) = line.split_once("certificate leaf") {
            if let Some((_, after_h)) = after_leaf.split_once("H\"") {
                if let Some((hex_part, _)) = after_h.split_once('"') {
                    if let Some(sha1) = normalize_sha1_hex(hex_part) {
                        return Some(sha1);
                    }
                }
            }
        }
    }
    None
}

#[cfg(any(target_os = "macos", test))]
fn designated_requirement_is_stable(codesign_dr_output: &str) -> bool {
    let expected_ident = format!("identifier \"{MACOS_LABEL}\"");
    codesign_dr_output.lines().map(str::trim).any(|line| {
        line.starts_with("designated =>")
            && line.contains(&expected_ident)
            && line.contains("certificate leaf")
            && !line.to_ascii_lowercase().contains("cdhash")
    })
}

#[cfg(any(target_os = "macos", test))]
fn designated_requirement_matches_expected_leaf(
    codesign_dr_output: &str,
    expected_sha1: Option<&str>,
) -> bool {
    if !designated_requirement_is_stable(codesign_dr_output) {
        return false;
    }
    match expected_sha1 {
        Some(expected) => {
            let Some(expected_norm) = normalize_sha1_hex(expected) else {
                return false;
            };
            extract_stable_designated_requirement_leaf_sha1(codesign_dr_output).as_deref()
                == Some(expected_norm.as_str())
        }
        None => true,
    }
}

#[cfg(target_os = "macos")]
fn run_security_stdout(args: &[&str]) -> Option<String> {
    let out = Command::new("security").args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Checks whether `sha1` corresponds to an existing local `"Agnostr"` certificate in the user's
/// Keychain (never matching personal Apple Developer certificates).
#[cfg(target_os = "macos")]
fn keychain_contains_local_agnostr_sha1(sha1: &str) -> bool {
    if let Some(stdout) = run_security_stdout(&["find-identity", "-p", "codesigning"]) {
        if parse_security_find_identity_entries(&stdout)
            .iter()
            .any(|(id, name)| id == sha1 && name == MACOS_LOCAL_SIGNER_CN)
        {
            return true;
        }
    }
    if let Some(stdout) =
        run_security_stdout(&["find-certificate", "-a", "-Z", "-c", MACOS_LOCAL_SIGNER_CN])
    {
        if parse_security_find_certificate_sha1s_exact_cn(&stdout, MACOS_LOCAL_SIGNER_CN)
            .iter()
            .any(|id| id == sha1)
        {
            return true;
        }
    }
    false
}

/// Read-only lookup for an existing local `"Agnostr"` signing identity (pinned file first,
/// then Login Keychain) without ever creating or modifying Keychain items.
#[cfg(target_os = "macos")]
fn find_existing_local_agnostr_codesign_identity() -> Option<String> {
    if let Some(pin_path) = codesign_identity_pin_path() {
        if let Ok(raw) = std::fs::read_to_string(&pin_path) {
            if let Some(pinned_sha1) = normalize_sha1_hex(&raw) {
                if keychain_contains_local_agnostr_sha1(&pinned_sha1) {
                    return Some(pinned_sha1);
                }
            }
        }
    }
    run_security_stdout(&["find-identity", "-p", "codesigning"])
        .and_then(|out| parse_security_find_identity(&out))
        .or_else(|| {
            run_security_stdout(&["find-certificate", "-a", "-Z", "-c", MACOS_LOCAL_SIGNER_CN])
                .and_then(|out| {
                    parse_security_find_certificate_sha1s_exact_cn(&out, MACOS_LOCAL_SIGNER_CN)
                        .into_iter()
                        .next()
                })
        })
}

#[cfg(target_os = "macos")]
fn resolve_identity_query_to_sha1(query: &str) -> Option<String> {
    let trimmed = query.trim();
    if let Some(sha1) = normalize_sha1_hex(trimmed) {
        return Some(sha1);
    }
    let query_lower = trimmed.to_ascii_lowercase();
    for args in [
        &["find-identity", "-v", "-p", "codesigning"][..],
        &["find-identity", "-p", "codesigning"][..],
    ] {
        if let Some(stdout) = run_security_stdout(args) {
            let entries = parse_security_find_identity_entries(&stdout);
            if let Some((sha1, _)) = entries.iter().find(|(_, name)| name == trimmed) {
                return Some(sha1.clone());
            }
            if let Some((sha1, _)) = entries
                .iter()
                .find(|(_, name)| name.to_ascii_lowercase().contains(&query_lower))
            {
                return Some(sha1.clone());
            }
        }
    }
    if let Some(stdout) = run_security_stdout(&["find-certificate", "-a", "-Z", "-c", trimmed]) {
        if let Some(sha1) = parse_security_find_certificate_sha1s(&stdout).into_iter().next() {
            return Some(sha1);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn save_pinned_codesign_identity(sha1: &str) {
    let Some(path) = codesign_identity_pin_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("txt.tmp");
    if std::fs::write(&tmp, format!("{sha1}\n")).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

#[cfg(target_os = "macos")]
fn macos_login_keychain_path() -> Option<PathBuf> {
    if let Some(home) = dirs::home_dir() {
        let keychains = home.join("Library").join("Keychains");
        let db = keychains.join("login.keychain-db");
        if db.exists() {
            return Some(db);
        }
        let legacy = keychains.join("login.keychain");
        if legacy.exists() {
            return Some(legacy);
        }
    }
    let stdout = run_security_stdout(&["default-keychain", "-d", "user"])?;
    let path_str = stdout.trim().trim_matches('"').trim();
    if path_str.is_empty() {
        None
    } else {
        Some(PathBuf::from(path_str))
    }
}

#[cfg(target_os = "macos")]
struct TempDirGuard(PathBuf);

#[cfg(target_os = "macos")]
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(target_os = "macos")]
fn create_and_import_local_macos_codesign_identity() -> Result<String> {
    use rand::RngCore;
    use std::os::unix::fs::DirBuilderExt;
    use zeroize::Zeroizing;

    let login_keychain = macos_login_keychain_path()
        .ok_or_else(|| anyhow!("Unable to locate macOS login keychain"))?;

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let temp_dir = std::env::temp_dir().join(format!(
        "aggregate-host-codesign-{}-{nanos}",
        std::process::id()
    ));
    let mut builder = std::fs::DirBuilder::new();
    builder.mode(0o700);
    builder
        .create(&temp_dir)
        .with_context(|| format!("Failed to create temp dir {}", temp_dir.display()))?;
    let _guard = TempDirGuard(temp_dir.clone());

    let cnf_path = temp_dir.join("openssl.cnf");
    let key_path = temp_dir.join("signer.key");
    let crt_path = temp_dir.join("signer.crt");
    let p12_path = temp_dir.join("signer.p12");

    let openssl_cnf = format!(
        "[req]\n\
         distinguished_name = dn\n\
         x509_extensions = v3_codesign\n\
         prompt = no\n\
         \n\
         [dn]\n\
         CN = {MACOS_LOCAL_SIGNER_CN}\n\
         O = {MACOS_LOCAL_SIGNER_CN}\n\
         \n\
         [v3_codesign]\n\
         basicConstraints = CA:FALSE\n\
         keyUsage = digitalSignature\n\
         extendedKeyUsage = codeSigning\n"
    );
    std::fs::write(&cnf_path, openssl_cnf)
        .context("Failed to write temporary OpenSSL config")?;

    let req_out = Command::new("/usr/bin/openssl")
        .args([
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "7300",
            "-subj",
            MACOS_LOCAL_SIGNER_SUBJ,
            "-keyout",
        ])
        .arg(&key_path)
        .arg("-out")
        .arg(&crt_path)
        .arg("-config")
        .arg(&cnf_path)
        .output()
        .context("Failed to execute /usr/bin/openssl req")?;
    if !req_out.status.success() {
        return Err(anyhow!(
            "openssl req failed: {}",
            String::from_utf8_lossy(&req_out.stderr).trim()
        ));
    }

    let fp_out = Command::new("/usr/bin/openssl")
        .args(["x509", "-in"])
        .arg(&crt_path)
        .args(["-noout", "-fingerprint", "-sha1"])
        .output()
        .context("Failed to execute /usr/bin/openssl x509 -fingerprint")?;
    if !fp_out.status.success() {
        return Err(anyhow!(
            "openssl x509 -fingerprint failed: {}",
            String::from_utf8_lossy(&fp_out.stderr).trim()
        ));
    }
    let sha1 = parse_openssl_sha1_fingerprint(&String::from_utf8_lossy(&fp_out.stdout))
        .ok_or_else(|| anyhow!("Unable to parse SHA-1 fingerprint from openssl output"))?;

    // macOS `security import` rejects empty PKCS#12 passphrases (`MAC verification failed`),
    // so generate an ephemeral in-memory passphrase used only for this temporary `.p12`.
    let mut pass_bytes = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut pass_bytes);
    let ephemeral_pass = Zeroizing::new(hex::encode(pass_bytes));

    // Try `-legacy` first (required by OpenSSL 3.x for macOS Keychain PKCS#12 compatibility),
    // then fall back to standard export for macOS LibreSSL which rejects `-legacy`.
    let legacy_ok = Command::new("/usr/bin/openssl")
        .args(["pkcs12", "-export", "-legacy", "-inkey"])
        .arg(&key_path)
        .arg("-in")
        .arg(&crt_path)
        .arg("-out")
        .arg(&p12_path)
        .args(["-passout", "env:AGGREGATE_P12_PASS"])
        .env("AGGREGATE_P12_PASS", ephemeral_pass.as_str())
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);

    if !legacy_ok {
        let p12_out = Command::new("/usr/bin/openssl")
            .args(["pkcs12", "-export", "-inkey"])
            .arg(&key_path)
            .arg("-in")
            .arg(&crt_path)
            .arg("-out")
            .arg(&p12_path)
            .args(["-passout", "env:AGGREGATE_P12_PASS"])
            .env("AGGREGATE_P12_PASS", ephemeral_pass.as_str())
            .output()
            .context("Failed to execute /usr/bin/openssl pkcs12 -export")?;
        if !p12_out.status.success() {
            return Err(anyhow!(
                "openssl pkcs12 -export failed: {}",
                String::from_utf8_lossy(&p12_out.stderr).trim()
            ));
        }
    }

    let import_out = Command::new("security")
        .arg("import")
        .arg(&p12_path)
        .arg("-k")
        .arg(&login_keychain)
        .args(["-P", ephemeral_pass.as_str(), "-T", "/usr/bin/codesign"])
        .output()
        .context("Failed to execute security import")?;
    if !import_out.status.success() {
        return Err(anyhow!(
            "security import failed: {}",
            String::from_utf8_lossy(&import_out.stderr).trim()
        ));
    }

    Ok(sha1)
}

/// Resolves or creates a persistent local `"Agnostr"` macOS code signing identity (40-hex
/// uppercase SHA-1) so `Aggregate Host.app` retains a stable certificate-pinned Designated
/// Requirement across updates without ever auto-selecting personal Apple Developer certificates.
#[cfg(target_os = "macos")]
fn resolve_or_create_macos_codesign_identity() -> Option<String> {
    // 1. Explicit environment override (`AGGREGATE_CODESIGN_IDENTITY`).
    if let Ok(raw_override) = std::env::var(MACOS_CODESIGN_IDENTITY_ENV) {
        let trimmed = raw_override.trim();
        if !trimmed.is_empty() {
            if trimmed == "-" {
                tracing::info!(
                    "{MACOS_CODESIGN_IDENTITY_ENV}=- requested ad-hoc signing; skipping certificate lookup"
                );
                return None;
            }
            if let Some(sha1) = resolve_identity_query_to_sha1(trimmed) {
                return Some(sha1);
            }
            tracing::warn!(
                value = %trimmed,
                "{MACOS_CODESIGN_IDENTITY_ENV} did not match any keychain code signing identity; falling back to ad-hoc signing"
            );
            return None;
        }
    }

    // 2. Pinned identity file (`~/Library/Application Support/agnostr/aggregate-host/codesign-identity.txt`):
    //    ONLY reuse if it matches a dedicated local `"Agnostr"` certificate in Keychain (migrating
    //    Macs previously pinned to personal Apple Developer certs cleanly to `"Agnostr"` once).
    if let Some(pin_path) = codesign_identity_pin_path() {
        if let Ok(raw) = std::fs::read_to_string(&pin_path) {
            if let Some(pinned_sha1) = normalize_sha1_hex(&raw) {
                if keychain_contains_local_agnostr_sha1(&pinned_sha1) {
                    return Some(pinned_sha1);
                }
                tracing::info!(
                    sha1 = %pinned_sha1,
                    "Previously pinned macOS code signing identity is not an \"{MACOS_LOCAL_SIGNER_CN}\" local certificate; migrating to dedicated local \"{MACOS_LOCAL_SIGNER_CN}\" signer"
                );
            }
        }
    }

    // 3. Existing local `"Agnostr"` certificate in Login Keychain (NEVER auto-pick personal
    //    Developer ID / Apple Development certificates).
    if let Some(sha1) = find_existing_local_agnostr_codesign_identity() {
        save_pinned_codesign_identity(&sha1);
        return Some(sha1);
    }

    // 4. Auto-create a persistent 20-year local `/CN=Agnostr/O=Agnostr` code signing certificate once.
    match create_and_import_local_macos_codesign_identity() {
        Ok(sha1) => {
            save_pinned_codesign_identity(&sha1);
            tracing::info!(
                sha1 = %sha1,
                "Created persistent 20-year local macOS code signing identity ({MACOS_LOCAL_SIGNER_SUBJ})"
            );
            Some(sha1)
        }
        Err(err) => {
            tracing::warn!(
                error = %err,
                "Unable to create local macOS code signing identity; falling back to ad-hoc signing"
            );
            None
        }
    }
}

#[cfg(target_os = "macos")]
fn codesign_bundle_is_valid(bundle_root: &Path) -> bool {
    Command::new("codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(bundle_root)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn codesign_bundle_designated_requirement(bundle_root: &Path) -> Option<String> {
    let out = Command::new("codesign")
        .args(["-d", "-r", "-"])
        .arg(bundle_root)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    Some(format!("{stdout}\n{stderr}"))
}

#[cfg(target_os = "macos")]
fn has_explicit_codesign_identity_env() -> bool {
    std::env::var(MACOS_CODESIGN_IDENTITY_ENV)
        .ok()
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

/// Returns true only when `bundle_root` has an active, stable `certificate leaf` Designated
/// Requirement (zero `cdhash`) AND — when `AGGREGATE_CODESIGN_IDENTITY` is not explicitly set —
/// its pinned leaf SHA-1 matches the user's local `"Agnostr"` certificate so legacy
/// personal-cert or ad-hoc bundles auto-upgrade cleanly on install/update.
#[cfg(target_os = "macos")]
fn codesign_bundle_has_stable_requirement(bundle_root: &Path) -> bool {
    let Some(dr) = codesign_bundle_designated_requirement(bundle_root) else {
        return false;
    };
    if has_explicit_codesign_identity_env() {
        return designated_requirement_is_stable(&dr);
    }
    let Some(expected_agnostr_sha1) = find_existing_local_agnostr_codesign_identity() else {
        return false;
    };
    designated_requirement_matches_expected_leaf(&dr, Some(&expected_agnostr_sha1))
}

/// Read-only summary of `~/Applications/Aggregate Host.app`'s macOS code signature stability,
/// used by `aggregate-host status` and permission diagnostics.
#[cfg(target_os = "macos")]
pub fn macos_bundle_signing_summary() -> Option<String> {
    let bundle_root = macos_app_bundle_path().ok()?;
    if !bundle_root.exists() {
        return None;
    }
    if !codesign_bundle_is_valid(&bundle_root) {
        return Some(
            "Unsigned or invalid signature (run `aggregate-host install-service` to repair)"
                .to_string(),
        );
    }
    if codesign_bundle_has_stable_requirement(&bundle_root) {
        Some("Stable (Agnostr certificate-pinned, persists across updates)".to_string())
    } else if codesign_bundle_designated_requirement(&bundle_root)
        .as_deref()
        .map(designated_requirement_is_stable)
        .unwrap_or(false)
    {
        Some(
            "Stable (non-Agnostr cert — run `aggregate-host install-service` to migrate to local Agnostr cert)"
                .to_string(),
        )
    } else {
        Some(
            "Ad-hoc (cdhash — run `aggregate-host install-service` to upgrade to stable signing)"
                .to_string(),
        )
    }
}

#[cfg(target_os = "macos")]
fn sign_macos_app_bundle(bundle_root: &Path, identity_sha1: Option<&str>) -> bool {
    if let Some(sha1) = identity_sha1 {
        let stable_dr = build_stable_designated_requirement(sha1);
        match Command::new("codesign")
            .args([
                "--force",
                "--deep",
                "--sign",
                sha1,
                "--timestamp=none",
                "--identifier",
                MACOS_LABEL,
                "--requirements",
                &stable_dr,
            ])
            .arg(bundle_root)
            .output()
        {
            Ok(out) if out.status.success() => {
                tracing::info!(
                    identity = %sha1,
                    "Signed Aggregate Host.app with stable certificate-pinned Designated Requirement"
                );
                return true;
            }
            Ok(out) => {
                tracing::warn!(
                    identity = %sha1,
                    stderr = %String::from_utf8_lossy(&out.stderr).trim(),
                    "Stable certificate codesign failed (e.g. locked keychain); falling back to ad-hoc signing"
                );
            }
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    "codesign unavailable; continuing without signature"
                );
                return false;
            }
        }
    }

    match Command::new("codesign")
        .args(["--force", "--deep", "--sign", "-"])
        .arg(bundle_root)
        .output()
    {
        Ok(out) if !out.status.success() => {
            tracing::warn!(
                stderr = %String::from_utf8_lossy(&out.stderr).trim(),
                "codesign ad-hoc signing returned non-zero status; continuing"
            );
            false
        }
        Err(err) => {
            tracing::warn!(error = %err, "codesign unavailable; continuing without ad-hoc signature");
            false
        }
        Ok(_) => true,
    }
}

/// Creates or updates `~/Applications/Aggregate Host.app` and signs it with a stable
/// certificate-pinned Designated Requirement (no `cdhash`) so macOS TCC Accessibility and
/// Screen Recording grants persist across `aggregate-host` updates.
/// Idempotent: if the binary, Info.plist, and stable code signature are already up to date
/// (or if no stable signing identity is available and the existing signature is valid), skips
/// copying and re-signing. Legacy ad-hoc bundles automatically upgrade once to stable signing.
/// Returns the bundle root path (`~/Applications/Aggregate Host.app`).
#[cfg(target_os = "macos")]
pub fn ensure_macos_app_bundle(source_exe: &Path) -> Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;

    let bundle_root = macos_app_bundle_path()?;
    let contents_dir = bundle_root.join("Contents");
    let macos_dir = contents_dir.join("MacOS");
    let dest_exe = macos_bundle_executable_path(&bundle_root);
    let info_plist_path = contents_dir.join("Info.plist");
    let plist_body = build_macos_app_info_plist(env!("CARGO_PKG_VERSION"));

    let same_file = match (std::fs::canonicalize(source_exe), std::fs::canonicalize(&dest_exe)) {
        (Ok(a), Ok(b)) => a == b,
        _ => source_exe == dest_exe,
    };
    let source_hash = file_sha256_hex(source_exe)?;
    let mut cached_identity: Option<Option<String>> = None;

    if dest_exe.exists() && info_plist_path.exists() {
        let dest_hash = file_sha256_hex(&dest_exe).ok();
        let stamped_source_hash = bundle_source_stamp_path()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .map(|s| s.trim().to_ascii_lowercase());
        let binary_matches = same_file
            || dest_hash.as_deref() == Some(source_hash.as_str())
            || stamped_source_hash.as_deref() == Some(source_hash.as_str());
        let plist_matches = std::fs::read_to_string(&info_plist_path)
            .ok()
            .as_deref()
            == Some(plist_body.as_str());

        if binary_matches && plist_matches && codesign_bundle_is_valid(&bundle_root) {
            if codesign_bundle_has_stable_requirement(&bundle_root) {
                return Ok(bundle_root);
            }
            let identity = resolve_or_create_macos_codesign_identity();
            if identity.is_none() {
                return Ok(bundle_root);
            }
            cached_identity = Some(identity);
        }
    }

    std::fs::create_dir_all(&macos_dir)
        .with_context(|| format!("Failed to create app bundle dir {}", macos_dir.display()))?;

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

    std::fs::write(&info_plist_path, &plist_body).with_context(|| {
        format!("Failed to write bundle Info.plist {}", info_plist_path.display())
    })?;

    let signing_identity = match cached_identity {
        Some(identity) => identity,
        None => resolve_or_create_macos_codesign_identity(),
    };

    if sign_macos_app_bundle(&bundle_root, signing_identity.as_deref()) {
        if let Some(stamp_path) = bundle_source_stamp_path() {
            if let Some(parent) = stamp_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::write(&stamp_path, &source_hash);
        }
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

#[cfg(any(target_os = "macos", test))]
fn build_macos_launch_agent_plist(exe: &str, cfg: &str, log: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.agnostr.aggregate-host</string>
  <key>AssociatedBundleIdentifiers</key>
  <string>com.agnostr.aggregate-host</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>run</string>
    <string>--tray</string>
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
        exe = xml_escape(exe),
        cfg = xml_escape(cfg),
        log = xml_escape(log),
    )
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
    let plist = build_macos_launch_agent_plist(
        &bundle_exe.display().to_string(),
        &config_path.display().to_string(),
        &log_path.display().to_string(),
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
    if let Some(stamp_path) = bundle_source_stamp_path() {
        let _ = std::fs::remove_file(stamp_path);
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
pub fn restart_service() -> Result<String> {
    let uid = Command::new("id")
        .arg("-u")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("Unable to determine current macOS user ID"))?;

    let target = format!("gui/{uid}/{MACOS_LABEL}");
    let out = Command::new("launchctl")
        .args(["kickstart", "-k", &target])
        .output()
        .context("Failed to execute launchctl kickstart")?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(anyhow!(
            "Could not restart {target} ({stderr}). If not installed yet, run `aggregate-host install-service` first."
        ));
    }
    Ok(format!(
        "Restarted macOS LaunchAgent ({target}) without modifying Aggregate Host.app."
    ))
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

#[cfg(any(target_os = "linux", test))]
fn build_linux_user_unit(exe: &str, cfg: &str) -> String {
    format!(
        r#"[Unit]
Description=Agnostr Aggregate P2P Remote Desktop Host
After=graphical-session.target network-online.target

[Service]
ExecStart="{exe}" run --tray --config "{cfg}"
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
"#,
    )
}

#[cfg(target_os = "linux")]
pub fn install_service(config_path: &Path) -> Result<String> {
    let exe = current_exe_path()?;
    let unit_path = linux_unit_path()?;
    if let Some(parent) = unit_path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    let unit = build_linux_user_unit(&exe.display().to_string(), &config_path.display().to_string());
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
pub fn restart_service() -> Result<String> {
    let status = Command::new("systemctl")
        .args(["--user", "restart", LINUX_UNIT])
        .status()
        .context("Failed to execute systemctl --user restart")?;
    if !status.success() {
        return Err(anyhow!(
            "systemctl --user restart {LINUX_UNIT} failed with status {status}"
        ));
    }
    Ok(format!("Restarted systemd user service {LINUX_UNIT}"))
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

/// Builds a hidden zero-Admin Windows Startup folder VBScript launcher that starts
/// `aggregate-host.exe run --tray --config <config_path>` silently on login with zero console window.
#[cfg(any(target_os = "windows", test))]
fn build_windows_startup_vbs(exe: &str, config: &str) -> String {
    let escape_vbs = |raw: &str| -> String {
        raw.chars()
            .filter(|c| !matches!(c, '\r' | '\n'))
            .collect::<String>()
            .replace('"', "\"\"")
    };
    let safe_exe = escape_vbs(exe);
    let safe_cfg = escape_vbs(config);
    format!(
        "CreateObject(\"WScript.Shell\").Run \"\"\"{safe_exe}\"\" run --tray --config \"\"{safe_cfg}\"\"\", 0, False\r\n"
    )
}

#[cfg(any(target_os = "windows", test))]
fn extract_config_path_from_windows_vbs(vbs: &str) -> Option<PathBuf> {
    let (_, after_marker) = vbs
        .split_once("run --tray --config \"\"")
        .or_else(|| vbs.split_once("run --config \"\""))?;
    let (raw_cfg, _) = after_marker.split_once("\"\"\", 0, False")?;
    let unescaped = raw_cfg.replace("\"\"", "\"");
    let trimmed = unescaped.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

#[cfg(target_os = "windows")]
fn windows_hidden_command(program: &str) -> Command {
    use std::os::windows::process::CommandExt;

    let mut cmd = Command::new(program);
    cmd.creation_flags(WINDOWS_CREATE_NO_WINDOW);
    cmd
}

#[cfg(target_os = "windows")]
fn windows_startup_vbs_path() -> Result<PathBuf> {
    let appdata = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .or_else(dirs::config_dir)
        .ok_or_else(|| anyhow!("Unable to resolve Windows %APPDATA% directory"))?;
    Ok(appdata
        .join("Microsoft")
        .join("Windows")
        .join("Start Menu")
        .join("Programs")
        .join("Startup")
        .join(WINDOWS_STARTUP_VBS_NAME))
}

#[cfg(target_os = "windows")]
fn stop_other_windows_daemons() {
    let my_pid = std::process::id();
    let _ = windows_hidden_command("taskkill")
        .args([
            "/F",
            "/FI",
            &format!("PID ne {my_pid}"),
            "/IM",
            "aggregate-host.exe",
        ])
        .output();
    std::thread::sleep(std::time::Duration::from_millis(250));
}

#[cfg(target_os = "windows")]
fn cleanup_legacy_windows_task() {
    let _ = windows_hidden_command("schtasks")
        .args(["/End", "/TN", WINDOWS_TASK])
        .output();
    let _ = windows_hidden_command("schtasks")
        .args(["/Delete", "/F", "/TN", WINDOWS_TASK])
        .output();
}

#[cfg(target_os = "windows")]
fn spawn_windows_background_daemon(exe: &Path, config_path: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;

    Command::new(exe)
        .args(["run", "--tray", "--config"])
        .arg(config_path)
        .creation_flags(WINDOWS_CREATE_NO_WINDOW | WINDOWS_DETACHED_PROCESS)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .with_context(|| {
            format!(
                "Failed to start hidden Windows background daemon {}",
                exe.display()
            )
        })?;
    Ok(())
}

#[cfg(target_os = "windows")]
pub fn install_service(config_path: &Path) -> Result<String> {
    let exe = current_exe_path()?;
    let vbs_path = windows_startup_vbs_path()?;
    if let Some(parent) = vbs_path.parent() {
        std::fs::create_dir_all(parent).with_context(|| {
            format!(
                "Failed to create Windows Startup directory {}",
                parent.display()
            )
        })?;
    }

    let vbs = build_windows_startup_vbs(
        &exe.display().to_string(),
        &config_path.display().to_string(),
    );
    let tmp_path = vbs_path.with_extension("vbs.tmp");
    std::fs::write(&tmp_path, &vbs)
        .with_context(|| format!("Failed to write {}", tmp_path.display()))?;
    std::fs::rename(&tmp_path, &vbs_path)
        .with_context(|| format!("Failed to install startup launcher {}", vbs_path.display()))?;

    cleanup_legacy_windows_task();
    stop_other_windows_daemons();
    spawn_windows_background_daemon(&exe, config_path)?;

    Ok(format!(
        "Installed zero-admin Windows Startup launcher ({}) and started background daemon",
        vbs_path.display()
    ))
}

#[cfg(target_os = "windows")]
pub fn uninstall_service() -> Result<String> {
    cleanup_legacy_windows_task();
    stop_other_windows_daemons();
    let vbs_path = windows_startup_vbs_path()?;
    if vbs_path.exists() {
        std::fs::remove_file(&vbs_path).with_context(|| {
            format!("Failed to remove Windows Startup launcher {}", vbs_path.display())
        })?;
    }
    Ok(format!(
        "Removed Windows Startup launcher ({}) and stopped background daemon",
        vbs_path.display()
    ))
}

#[cfg(target_os = "windows")]
pub fn restart_service() -> Result<String> {
    let exe = current_exe_path()?;
    let config_path = windows_startup_vbs_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|vbs| extract_config_path_from_windows_vbs(&vbs))
        .or_else(|| crate::config::default_config_path().ok())
        .ok_or_else(|| anyhow!("Unable to resolve aggregate-host config path"))?;

    stop_other_windows_daemons();
    spawn_windows_background_daemon(&exe, &config_path)?;
    Ok(format!(
        "Restarted hidden Windows background daemon ({})",
        exe.display()
    ))
}

#[cfg(target_os = "windows")]
pub fn service_status() -> String {
    if windows_startup_vbs_path()
        .map(|p| p.exists())
        .unwrap_or(false)
    {
        return "Installed (Windows Startup)".to_string();
    }
    let legacy_ok = windows_hidden_command("schtasks")
        .args(["/Query", "/TN", WINDOWS_TASK])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if legacy_ok {
        "Installed (Windows Startup)".to_string()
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
pub fn restart_service() -> Result<String> {
    Err(anyhow!("Background service restart is not supported on this OS"))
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

    #[test]
    fn file_sha256_hex_matches_known_digest() {
        let path = std::env::temp_dir().join(format!(
            "agg-sha-test-{}.bin",
            std::process::id()
        ));
        std::fs::write(&path, b"agnostr-aggregate-idempotent").unwrap();
        let h1 = file_sha256_hex(&path).unwrap();
        let h2 = file_sha256_hex(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(h1, h2);
        assert_eq!(h1.len(), 64);
        assert_eq!(
            h1,
            hex::encode(Sha256::digest(b"agnostr-aggregate-idempotent"))
        );
    }

    #[test]
    fn macos_launch_agent_plist_includes_gui_tcc_keys() {
        let plist = build_macos_launch_agent_plist(
            "/Users/test/Applications/Aggregate Host.app/Contents/MacOS/aggregate-host",
            "/Users/test/Library/Application Support/agnostr/aggregate-host/config.toml",
            "/Users/test/Library/Logs/aggregate-host.log",
        );
        assert!(plist.contains("<key>AssociatedBundleIdentifiers</key>"));
        assert!(plist.contains("<string>com.agnostr.aggregate-host</string>"));
        assert!(plist.contains("<key>LimitLoadToSessionType</key>"));
        assert!(plist.contains("<string>Aqua</string>"));
        assert!(plist.contains("<key>ProcessType</key>"));
        assert!(plist.contains("<string>Interactive</string>"));
        assert!(plist.contains("<string>run</string>\n    <string>--tray</string>\n    <string>--config</string>"));
    }

    #[test]
    fn daemon_permission_status_round_trips_for_current_pid() {
        let dir = std::env::temp_dir().join(format!("agg-status-test-{}", std::process::id()));
        let cfg = dir.join("config.toml");
        write_daemon_permission_status(&cfg);
        let live = read_live_daemon_permission_status(&cfg).expect("current pid should be alive");
        assert_eq!(live.pid, std::process::id());
        assert!(!live.active_session);

        write_daemon_status(&cfg, true);
        let live_busy =
            read_live_daemon_permission_status(&cfg).expect("current pid should be alive");
        assert!(live_busy.active_session);

        // Verify local disconnect request file creation and atomic consumption
        assert!(!consume_local_disconnect_request(&cfg));
        let req_path = disconnect_request_path(&cfg);
        std::fs::write(&req_path, "12345\n").unwrap();
        assert!(consume_local_disconnect_request(&cfg));
        assert!(!consume_local_disconnect_request(&cfg));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_security_find_identity_selects_only_local_agnostr_and_never_personal_apple_certs() {
        let dev_id = "1111111111111111111111111111111111111111";
        let apple_dev = "2222222222222222222222222222222222222222";
        let agnostr_local = "3333333333333333333333333333333333333333";
        let expired_agnostr = "4444444444444444444444444444444444444444";

        // Even when Developer ID and Apple Development are present, only `"Agnostr"` is selected.
        let mixed = format!(
            "  1) {dev_id} \"Developer ID Application: Alice Inc (TEAM123456)\"\n\
               2) {apple_dev} \"Apple Development: alice@example.com (TEAM123456)\"\n\
               3) {expired_agnostr} \"{MACOS_LOCAL_SIGNER_CN}\" (CSSMERR_TP_CERT_EXPIRED)\n\
               4) {agnostr_local} \"{MACOS_LOCAL_SIGNER_CN}\" (CSSMERR_TP_NOT_TRUSTED)\n\
                  2 valid identities found\n"
        );
        assert_eq!(
            parse_security_find_identity(&mixed).as_deref(),
            Some(agnostr_local)
        );

        // Personal Apple certs alone MUST return None (never auto-selected!).
        let personal_only = format!(
            "  1) {dev_id} \"Developer ID Application: Alice Inc (TEAM123456)\"\n\
               2) {apple_dev} \"Apple Development: alice@example.com (TEAM123456)\"\n\
               3) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA \"Agnostr Aggregate Host Local Signer\"\n"
        );
        assert_eq!(parse_security_find_identity(&personal_only), None);
    }

    #[test]
    fn build_stable_designated_requirement_omits_cdhash_and_pins_leaf() {
        let dr = build_stable_designated_requirement("5560718C3FBB4E006230AE63C5257579AC1402DF");
        assert_eq!(
            dr,
            "=designated => identifier \"com.agnostr.aggregate-host\" and certificate leaf = H\"5560718c3fbb4e006230ae63c5257579ac1402df\""
        );
        assert!(!dr.to_ascii_lowercase().contains("cdhash"));
        assert!(dr.contains("identifier \"com.agnostr.aggregate-host\""));
        assert!(dr.contains("certificate leaf = H\"5560718c3fbb4e006230ae63c5257579ac1402df\""));
    }

    #[test]
    fn designated_requirement_is_stable_detects_cdhash_vs_certificate_leaf() {
        let agnostr_sha1 = "3333333333333333333333333333333333333333";
        let personal_sha1 = "5560718C3FBB4E006230AE63C5257579AC1402DF";

        let stable_output = "Executable=/Users/test/Applications/Aggregate Host.app/Contents/MacOS/aggregate-host\n\
            designated => identifier \"com.agnostr.aggregate-host\" and certificate leaf = H\"5560718c3fbb4e006230ae63c5257579ac1402df\"\n";
        assert!(designated_requirement_is_stable(stable_output));
        assert!(designated_requirement_matches_expected_leaf(
            stable_output,
            Some(personal_sha1)
        ));
        // Bundle signed with personal Apple cert does NOT match expected Agnostr cert -> auto-migrates!
        assert!(!designated_requirement_matches_expected_leaf(
            stable_output,
            Some(agnostr_sha1)
        ));

        let adhoc_implicit = "Executable=/Users/test/Applications/Aggregate Host.app/Contents/MacOS/aggregate-host\n\
            # designated => cdhash H\"a0870ef66cac0d88aa94517d261ba1c299bda8ab\"\n";
        assert!(!designated_requirement_is_stable(adhoc_implicit));

        let adhoc_explicit = "designated => identifier \"com.agnostr.aggregate-host\" and cdhash H\"a0870ef66cac0d88aa94517d261ba1c299bda8ab\"\n";
        assert!(!designated_requirement_is_stable(adhoc_explicit));

        let wrong_identifier = "designated => identifier \"com.other.app\" and certificate leaf = H\"5560718c3fbb4e006230ae63c5257579ac1402df\"\n";
        assert!(!designated_requirement_is_stable(wrong_identifier));

        let commented_out = "# designated => identifier \"com.agnostr.aggregate-host\" and certificate leaf = H\"5560718c3fbb4e006230ae63c5257579ac1402df\"\n";
        assert!(!designated_requirement_is_stable(commented_out));
    }

    #[test]
    fn parse_openssl_and_find_certificate_sha1_extract_40_hex_uppercase() {
        let openssl_out =
            "SHA1 Fingerprint=84:81:61:12:e4:41:7d:9a:35:d9:1e:39:db:c1:15:31:88:e8:23:c3\n";
        assert_eq!(
            parse_openssl_sha1_fingerprint(openssl_out).as_deref(),
            Some("84816112E4417D9A35D91E39DBC1153188E823C3")
        );

        let cert_out = "\
SHA-256 hash: 1111111111111111111111111111111111111111111111111111111111111111\n\
SHA-1 hash: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n\
attributes:\n\
    \"labl\"<blob>=\"Agnostr Aggregate Host Local Signer\"\n\
SHA-256 hash: A0CB956295B4B1032204F5CCDA31185CD29802CE65E9CA9706805241150E3C5E\n\
SHA-1 hash: 7ab29dfcfde3d616cdaad70c52957817a1b3235f\n\
keychain: \"/Users/test/Library/Keychains/login.keychain-db\"\n\
attributes:\n\
    \"labl\"<blob>=\"Agnostr\"\n";
        assert_eq!(
            parse_security_find_certificate_sha1s(cert_out),
            vec![
                "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".to_string(),
                "7AB29DFCFDE3D616CDAAD70C52957817A1B3235F".to_string(),
            ]
        );
        assert_eq!(
            parse_security_find_certificate_sha1s_exact_cn(cert_out, "Agnostr"),
            vec!["7AB29DFCFDE3D616CDAAD70C52957817A1B3235F".to_string()]
        );
    }

    #[test]
    fn linux_user_unit_starts_host_with_tray_at_login() {
        let unit = build_linux_user_unit("/home/test/Agnostr Host/aggregate-host", "/home/test/config.toml");
        assert!(unit.contains("After=graphical-session.target network-online.target"));
        assert!(unit.contains("ExecStart=\"/home/test/Agnostr Host/aggregate-host\" run --tray --config \"/home/test/config.toml\""));
        assert!(unit.contains("WantedBy=default.target"));
    }

    #[test]
    fn windows_startup_vbs_formats_and_escapes_paths_cleanly() {
        let exe = r#"C:\Users\Jane Doe\AppData\Local\Agnostr\aggregate-host\aggregate-host.exe"#;
        let cfg = r#"C:\Users\Jane Doe\AppData\Roaming\agnostr\aggregate-host\config.toml"#;
        let vbs = build_windows_startup_vbs(exe, cfg);
        assert_eq!(
            vbs,
            "CreateObject(\"WScript.Shell\").Run \"\"\"C:\\Users\\Jane Doe\\AppData\\Local\\Agnostr\\aggregate-host\\aggregate-host.exe\"\" run --tray --config \"\"C:\\Users\\Jane Doe\\AppData\\Roaming\\agnostr\\aggregate-host\\config.toml\"\"\", 0, False\r\n"
        );
        assert_eq!(
            extract_config_path_from_windows_vbs(&vbs),
            Some(PathBuf::from(cfg))
        );

        // Reinstalling after upgrading must keep a custom path from the old launcher.
        assert_eq!(
            extract_config_path_from_windows_vbs(&vbs.replace("run --tray --config", "run --config")),
            Some(PathBuf::from(cfg))
        );

        // Quotes and injected newlines must be escaped / stripped cleanly
        let quoted_exe = "C:\\Program \"Files\"\r\n\\aggregate-host.exe";
        let quoted_cfg = "C:\\Users\\A\"B\n\\config.toml";
        let escaped = build_windows_startup_vbs(quoted_exe, quoted_cfg);
        assert_eq!(escaped.lines().count(), 1);
        assert!(escaped.contains("\"\"\"C:\\Program \"\"Files\"\"\\aggregate-host.exe\"\""));
        assert_eq!(
            extract_config_path_from_windows_vbs(&escaped),
            Some(PathBuf::from("C:\\Users\\A\"B\\config.toml"))
        );
    }
}
