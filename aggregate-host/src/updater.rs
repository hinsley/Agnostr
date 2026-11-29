use anyhow::{anyhow, Context, Result};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::process::Command as TokioCommand;
use tracing::{debug, info, warn};

const TRUSTED_GIT_URL: &str = "https://github.com/hinsley/Agnostr";
const TRUSTED_RELEASE_BASE: &str = "https://github.com/hinsley/Agnostr/releases/latest/download";
pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");

static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct UpdateLockGuard;

impl UpdateLockGuard {
    fn acquire() -> Result<Self> {
        if UPDATE_IN_PROGRESS.swap(true, Ordering::SeqCst) {
            return Err(anyhow!("An Aggregate Host update is already in progress"));
        }
        Ok(Self)
    }
}

impl Drop for UpdateLockGuard {
    fn drop(&mut self) {
        UPDATE_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Debug, Clone)]
pub enum UpdateOutcome {
    UpToDate {
        current_version: String,
    },
    Updated {
        previous_version: String,
        installed_version: Option<String>,
        binary_path: PathBuf,
        method: &'static str,
    },
}

/// Parses `major.minor.patch` (stripping optional leading `v` and `-prerelease` / `+build` suffixes).
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let core = stripped
        .split(['-', '+'])
        .next()
        .unwrap_or(stripped)
        .trim();
    if core.is_empty() {
        return None;
    }
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = match parts.next() {
        Some(p) => p.parse::<u64>().ok()?,
        None => 0,
    };
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// Returns true when `target` is strictly newer than `current`.
pub fn is_newer_version(current: &str, target: &str) -> bool {
    match (parse_semver(current), parse_semver(target)) {
        (Some(cur), Some(tgt)) => tgt > cur,
        _ => false,
    }
}

/// Extracts the version token from `<binary> --version` output (e.g. `aggregate-host 0.2.0`).
pub fn parse_binary_version_output(stdout: &str) -> Option<String> {
    for token in stdout.split_whitespace() {
        if let Some((maj, min, pat)) = parse_semver(token) {
            return Some(format!("{maj}.{min}.{pat}"));
        }
    }
    None
}

/// Parses a standard `SHA256SUMS.txt` file and returns the lowercase 64-hex SHA-256 digest
/// for `asset_name` (ignoring optional `*` binary-mode prefix or leading `./` / directory path).
pub fn parse_sha256sums_for_asset(sums_text: &str, asset_name: &str) -> Option<String> {
    let target_name = asset_name.trim();
    if target_name.is_empty() {
        return None;
    }
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let digest = parts.next()?;
        let filename_raw = parts.next()?;
        if digest.len() != 64 || !digest.chars().all(|c| c.is_ascii_hexdigit()) {
            continue;
        }
        let cleaned = filename_raw
            .trim_start_matches('*')
            .trim_start_matches("./");
        let basename = cleaned.rsplit(['/', '\\']).next().unwrap_or(cleaned);
        if cleaned == target_name || basename == target_name {
            return Some(digest.to_ascii_lowercase());
        }
    }
    None
}

fn file_sha256_hex(path: &Path) -> Result<String> {
    let mut file = std::fs::File::open(path)
        .with_context(|| format!("Failed to open {} for SHA-256 verification", path.display()))?;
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

fn current_release_target() -> Option<(&'static str, &'static str, &'static str)> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some(("aarch64-apple-darwin", "tar.gz", "aggregate-host")),
        ("macos", "x86_64") => Some(("x86_64-apple-darwin", "tar.gz", "aggregate-host")),
        ("linux", "x86_64") => Some(("x86_64-unknown-linux-gnu", "tar.gz", "aggregate-host")),
        ("windows", "x86_64") => Some(("x86_64-pc-windows-msvc", "zip", "aggregate-host.exe")),
        _ => None,
    }
}

fn enriched_path_env() -> OsString {
    let mut entries: Vec<PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        entries.push(home.join(".cargo").join("bin"));
        entries.push(home.join(".local").join("bin"));
    }
    #[cfg(unix)]
    {
        entries.push(PathBuf::from("/opt/homebrew/bin"));
        entries.push(PathBuf::from("/opt/homebrew/sbin"));
        entries.push(PathBuf::from("/usr/local/bin"));
        entries.push(PathBuf::from("/usr/bin"));
        entries.push(PathBuf::from("/bin"));
    }
    if let Some(existing) = std::env::var_os("PATH") {
        for p in std::env::split_paths(&existing) {
            if !entries.contains(&p) {
                entries.push(p);
            }
        }
    }
    std::env::join_paths(entries).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

fn find_executable(name: &str) -> Option<PathBuf> {
    let bin_name = if cfg!(windows) && !name.ends_with(".exe") {
        format!("{name}.exe")
    } else {
        name.to_string()
    };

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        candidates.push(home.join(".cargo").join("bin").join(&bin_name));
        candidates.push(home.join(".local").join("bin").join(&bin_name));
    }
    #[cfg(unix)]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin").join(&bin_name));
        candidates.push(PathBuf::from("/usr/local/bin").join(&bin_name));
        candidates.push(PathBuf::from("/usr/bin").join(&bin_name));
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            candidates.push(dir.join(&bin_name));
        }
    }

    candidates.into_iter().find(|p| p.is_file())
}

fn resolve_install_binary_destination() -> Result<PathBuf> {
    let bin_name = if cfg!(windows) {
        "aggregate-host.exe"
    } else {
        "aggregate-host"
    };

    // If running from an explicit CLI install location (not inside Aggregate Host.app
    // and not in a temporary directory), update that binary in place.
    if let Ok(cur) = std::env::current_exe() {
        let cur_str = cur.to_string_lossy();
        let inside_bundle = cur_str.contains("Aggregate Host.app");
        let inside_tmp = cur.starts_with(std::env::temp_dir());
        if !inside_bundle && !inside_tmp {
            if let Some(parent) = cur.parent() {
                if parent.exists() {
                    return Ok(cur);
                }
            }
        }
    }

    if let Some(home) = dirs::home_dir() {
        let cargo_bin = home.join(".cargo").join("bin");
        if cargo_bin.exists() {
            return Ok(cargo_bin.join(bin_name));
        }
        #[cfg(not(windows))]
        {
            return Ok(home.join(".local").join("bin").join(bin_name));
        }
        #[cfg(windows)]
        {
            if let Some(local_app) = dirs::data_local_dir() {
                return Ok(local_app
                    .join("Agnostr")
                    .join("aggregate-host")
                    .join(bin_name));
            }
            return Ok(cargo_bin.join(bin_name));
        }
    }

    Err(anyhow!(
        "Unable to determine destination directory for updated aggregate-host binary"
    ))
}

fn install_binary_atomically(src: &Path, dest: &Path) -> Result<()> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("Failed to create directory {}", parent.display()))?;
    }

    let staged = dest.with_extension(format!("new.{}", std::process::id()));
    std::fs::copy(src, &staged).with_context(|| {
        format!(
            "Failed to stage updated binary from {} to {}",
            src.display(),
            staged.display()
        )
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))?;
        std::fs::rename(&staged, dest).with_context(|| {
            format!(
                "Failed to replace binary {} with {}",
                dest.display(),
                staged.display()
            )
        })?;
    }

    #[cfg(windows)]
    {
        if dest.exists() {
            let backup = dest.with_extension("exe.old");
            let _ = std::fs::remove_file(&backup);
            let _ = std::fs::rename(dest, &backup);
        }
        std::fs::rename(&staged, dest).with_context(|| {
            format!(
                "Failed to replace binary {} with {}",
                dest.display(),
                staged.display()
            )
        })?;
    }

    Ok(())
}

async fn probe_binary_version(bin: &Path) -> Option<String> {
    let out = TokioCommand::new(bin)
        .arg("--version")
        .stdin(Stdio::null())
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    parse_binary_version_output(&text)
}

async fn try_download_verified_release(
    temp_dir: &Path,
    target_version: Option<&str>,
) -> Result<Option<(PathBuf, String)>> {
    let Some((target, ext, bin_name)) = current_release_target() else {
        debug!("No prebuilt release target configured for this OS/arch");
        return Ok(None);
    };

    let Some(curl_bin) = find_executable("curl") else {
        debug!("curl not found; skipping prebuilt release download");
        return Ok(None);
    };

    let asset_name = format!("aggregate-host-{target}.{ext}");
    let archive_url = format!("{TRUSTED_RELEASE_BASE}/{asset_name}");
    let sums_url = format!("{TRUSTED_RELEASE_BASE}/SHA256SUMS.txt");

    let archive_path = temp_dir.join(&asset_name);
    let sums_path = temp_dir.join("SHA256SUMS.txt");
    let path_env = enriched_path_env();

    let sums_out = TokioCommand::new(&curl_bin)
        .env("PATH", &path_env)
        .args([
            "-fsSL",
            "--retry",
            "2",
            "--connect-timeout",
            "15",
            "--max-time",
            "60",
            &sums_url,
            "-o",
        ])
        .arg(&sums_path)
        .stdin(Stdio::null())
        .output()
        .await
        .context("Failed to execute curl for SHA256SUMS.txt")?;

    if !sums_out.status.success() {
        debug!(
            url = %sums_url,
            stderr = %String::from_utf8_lossy(&sums_out.stderr).trim(),
            "Prebuilt SHA256SUMS.txt unavailable; falling back to source build"
        );
        return Ok(None);
    }

    let sums_text = std::fs::read_to_string(&sums_path)
        .context("Failed to read downloaded SHA256SUMS.txt")?;
    let Some(expected_sha) = parse_sha256sums_for_asset(&sums_text, &asset_name) else {
        debug!(asset = %asset_name, "Asset missing from SHA256SUMS.txt; falling back to source build");
        return Ok(None);
    };

    let arc_out = TokioCommand::new(&curl_bin)
        .env("PATH", &path_env)
        .args([
            "-fsSL",
            "--retry",
            "2",
            "--connect-timeout",
            "15",
            "--max-time",
            "180",
            &archive_url,
            "-o",
        ])
        .arg(&archive_path)
        .stdin(Stdio::null())
        .output()
        .await
        .context("Failed to execute curl for release archive")?;

    if !arc_out.status.success() {
        debug!(
            url = %archive_url,
            stderr = %String::from_utf8_lossy(&arc_out.stderr).trim(),
            "Prebuilt release archive unavailable; falling back to source build"
        );
        return Ok(None);
    }

    let actual_sha = file_sha256_hex(&archive_path)?;
    if actual_sha != expected_sha {
        warn!(
            asset = %asset_name,
            expected = %expected_sha,
            actual = %actual_sha,
            "Rejected downloaded release archive due to SHA-256 mismatch"
        );
        return Err(anyhow!(
            "SHA-256 checksum mismatch for {asset_name} (expected {expected_sha}, got {actual_sha})"
        ));
    }

    let extract_dir = temp_dir.join("extracted");
    std::fs::create_dir_all(&extract_dir)?;

    if ext == "tar.gz" {
        let tar_out = TokioCommand::new("tar")
            .env("PATH", &path_env)
            .arg("-xzf")
            .arg(&archive_path)
            .arg("-C")
            .arg(&extract_dir)
            .stdin(Stdio::null())
            .output()
            .await
            .context("Failed to extract .tar.gz release archive")?;
        if !tar_out.status.success() {
            return Err(anyhow!(
                "Failed to extract {asset_name}: {}",
                String::from_utf8_lossy(&tar_out.stderr).trim()
            ));
        }
    } else {
        #[cfg(windows)]
        {
            let ps_archive = archive_path.display().to_string().replace('\'', "''");
            let ps_extract = extract_dir.display().to_string().replace('\'', "''");
            let ps_out = TokioCommand::new("powershell")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    &format!(
                        "Expand-Archive -Path '{ps_archive}' -DestinationPath '{ps_extract}' -Force"
                    ),
                ])
                .stdin(Stdio::null())
                .output()
                .await
                .context("Failed to extract Windows .zip release archive")?;
            if !ps_out.status.success() {
                return Err(anyhow!(
                    "Failed to extract {asset_name}: {}",
                    String::from_utf8_lossy(&ps_out.stderr).trim()
                ));
            }
        }
        #[cfg(not(windows))]
        {
            let unzip_out = TokioCommand::new("unzip")
                .env("PATH", &path_env)
                .arg("-o")
                .arg(&archive_path)
                .arg("-d")
                .arg(&extract_dir)
                .stdin(Stdio::null())
                .output()
                .await
                .context("Failed to extract .zip release archive")?;
            if !unzip_out.status.success() {
                return Err(anyhow!(
                    "Failed to extract {asset_name}: {}",
                    String::from_utf8_lossy(&unzip_out.stderr).trim()
                ));
            }
        }
    }

    let extracted_bin = extract_dir.join(bin_name);
    if !extracted_bin.is_file() {
        return Err(anyhow!(
            "Extracted release archive did not contain expected binary {bin_name}"
        ));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&extracted_bin, std::fs::Permissions::from_mode(0o755))?;
    }

    let Some(extracted_ver) = probe_binary_version(&extracted_bin).await else {
        debug!("Unable to read version from downloaded release binary; falling back to source build");
        return Ok(None);
    };

    if !is_newer_version(CURRENT_VERSION, &extracted_ver) {
        debug!(
            current = CURRENT_VERSION,
            downloaded = %extracted_ver,
            "Latest GitHub release binary is not newer than current version; falling back to source build"
        );
        return Ok(None);
    }

    if let Some(tv) = target_version {
        if is_newer_version(&extracted_ver, tv) {
            debug!(
                downloaded = %extracted_ver,
                target = tv,
                "Latest GitHub release lags behind requested target version; falling back to source build"
            );
            return Ok(None);
        }
    }

    let dest = resolve_install_binary_destination()?;
    install_binary_atomically(&extracted_bin, &dest)?;
    Ok(Some((dest, extracted_ver)))
}

async fn install_via_cargo() -> Result<(PathBuf, Option<String>)> {
    let cargo_bin = find_executable("cargo").ok_or_else(|| {
        anyhow!(
            "Prebuilt release unavailable and `cargo` was not found in PATH or ~/.cargo/bin. Install Rust from https://rustup.rs or run the manual update command."
        )
    })?;

    let path_env = enriched_path_env();
    let out = TokioCommand::new(&cargo_bin)
        .env("PATH", &path_env)
        .args([
            "install",
            "--git",
            TRUSTED_GIT_URL,
            "--locked",
            "--force",
            "aggregate-host",
        ])
        .stdin(Stdio::null())
        .output()
        .await
        .with_context(|| format!("Failed to launch {}", cargo_bin.display()))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let tail: Vec<&str> = stderr
            .lines()
            .rev()
            .take(6)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        return Err(anyhow!("cargo install failed: {}", tail.join(" | ")));
    }

    let bin_name = if cfg!(windows) {
        "aggregate-host.exe"
    } else {
        "aggregate-host"
    };

    let installed_bin = std::env::var_os("CARGO_INSTALL_ROOT")
        .map(PathBuf::from)
        .map(|r| r.join("bin").join(bin_name))
        .filter(|p| p.is_file())
        .or_else(|| {
            dirs::home_dir()
                .map(|h| h.join(".cargo").join("bin").join(bin_name))
                .filter(|p| p.is_file())
        })
        .or_else(|| find_executable("aggregate-host"))
        .ok_or_else(|| {
            anyhow!("cargo install succeeded, but ~/.cargo/bin/{bin_name} could not be located")
        })?;

    let installed_ver = probe_binary_version(&installed_bin).await;
    Ok((installed_bin, installed_ver))
}

async fn run_service_subcommand(
    bin: &Path,
    subcommand: &str,
    config_path: &Path,
) -> Result<()> {
    let path_env = enriched_path_env();
    let out = TokioCommand::new(bin)
        .env("PATH", &path_env)
        .args([subcommand, "--config"])
        .arg(config_path)
        .stdin(Stdio::null())
        .output()
        .await
        .with_context(|| format!("Failed to run {} {subcommand}", bin.display()))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(anyhow!(
            "{} {subcommand} failed (status {}): {detail}",
            bin.display(),
            out.status
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn spawn_detached_service_script(
    bin: &Path,
    config_path: &Path,
    include_install: bool,
) -> Result<()> {
    let log_path = dirs::home_dir()
        .map(|h| {
            #[cfg(target_os = "macos")]
            {
                h.join("Library")
                    .join("Logs")
                    .join("aggregate-host-update.log")
            }
            #[cfg(not(target_os = "macos"))]
            {
                h.join(".local")
                    .join("state")
                    .join("aggregate-host-update.log")
            }
        })
        .unwrap_or_else(|| std::env::temp_dir().join("aggregate-host-update.log"));
    if let Some(parent) = log_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let script = if include_install {
        r#"trap "" TERM; "$1" install-service --config "$2" >>"$3" 2>&1; "$1" restart-service --config "$2" >>"$3" 2>&1"#
    } else {
        r#"trap "" TERM; "$1" restart-service --config "$2" >>"$3" 2>&1"#
    };

    std::process::Command::new("/bin/sh")
        .env("PATH", enriched_path_env())
        .args(["-c", script, "_"])
        .arg(bin)
        .arg(config_path)
        .arg(&log_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .context("Failed to spawn detached service update/restart helper")?;
    Ok(())
}

#[cfg(windows)]
fn spawn_detached_service_restart(
    bin: &Path,
    config_path: &Path,
    include_install: bool,
) -> Result<()> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;

    // On Windows, `install-service` updates the Startup `.vbs`, terminates the old daemon,
    // and launches the updated hidden daemon in one zero-admin step.
    let subcmd = if include_install {
        "install-service"
    } else {
        "restart-service"
    };
    std::process::Command::new(bin)
        .env("PATH", enriched_path_env())
        .args([subcmd, "--config"])
        .arg(config_path)
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .context("Failed to spawn Windows service restart")?;
    Ok(())
}

/// Performs a verified self-update from the hardcoded `hinsley/Agnostr` repository:
/// 1. `checking` — compares `target_version` against `CURRENT_VERSION`.
/// 2. `downloading` — attempts prebuilt GitHub release download + SHA-256 verification.
/// 3. `building` — falls back to `cargo install --git https://github.com/hinsley/Agnostr --locked --force aggregate-host`.
/// 4. `installing` — stages binary & runs `<new_binary> install-service`.
/// 5. `restarting` — emits `restarting`, waits 450ms for NIP-44 flush, and runs `<new_binary> restart-service`.
pub async fn perform_self_update<F>(
    config_path: &Path,
    target_version: Option<&str>,
    is_daemon: bool,
    mut on_status: F,
) -> Result<UpdateOutcome>
where
    F: FnMut(&'static str, String),
{
    let _guard = UpdateLockGuard::acquire()?;

    let clean_target = target_version
        .map(str::trim)
        .filter(|s| !s.is_empty());

    on_status(
        "checking",
        format!("Checking for updates (current v{CURRENT_VERSION})…"),
    );

    if let Some(tv) = clean_target {
        if !is_newer_version(CURRENT_VERSION, tv) {
            on_status(
                "up-to-date",
                format!("Already up to date (v{CURRENT_VERSION})"),
            );
            return Ok(UpdateOutcome::UpToDate {
                current_version: CURRENT_VERSION.to_string(),
            });
        }
    }

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let temp_dir = std::env::temp_dir().join(format!(
        "aggregate-host-update-{}-{now_ms}",
        std::process::id()
    ));
    std::fs::create_dir_all(&temp_dir)?;
    let _temp_guard = TempDirGuard(temp_dir.clone());

    on_status(
        "downloading",
        "Checking prebuilt GitHub release archive…".to_string(),
    );

    let (installed_bin, installed_version, method) =
        match try_download_verified_release(&temp_dir, clean_target).await? {
            Some((bin_path, ver)) => {
                info!(version = %ver, path = %bin_path.display(), "Downloaded and verified release binary");
                (bin_path, Some(ver), "release-archive")
            }
            None => {
                on_status(
                    "building",
                    "Building latest Aggregate Host from source with Cargo…".to_string(),
                );
                let (bin_path, ver) = install_via_cargo().await?;
                info!(version = ?ver, path = %bin_path.display(), "Built aggregate-host via cargo install");
                (bin_path, ver, "cargo-install")
            }
        };

    let ver_label = installed_version
        .as_deref()
        .map(|v| format!(" v{v}"))
        .unwrap_or_default();

    on_status(
        "installing",
        format!("Installing Aggregate Host{ver_label} background service…"),
    );

    #[cfg(target_os = "macos")]
    let defer_install_into_restart = is_daemon && crate::service::is_running_inside_macos_bundle();
    #[cfg(target_os = "windows")]
    let defer_install_into_restart = is_daemon;
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let defer_install_into_restart = false;

    if !defer_install_into_restart {
        run_service_subcommand(&installed_bin, "install-service", config_path).await?;
    }

    on_status(
        "restarting",
        format!("Restarting Aggregate Host{ver_label} daemon…"),
    );

    // Allow outbound NIP-44 `update-status` event to flush cleanly to relays before restarting.
    tokio::time::sleep(Duration::from_millis(450)).await;

    if is_daemon {
        #[cfg(unix)]
        {
            spawn_detached_service_script(&installed_bin, config_path, defer_install_into_restart)?;
        }
        #[cfg(windows)]
        {
            spawn_detached_service_restart(&installed_bin, config_path, defer_install_into_restart)?;
        }
    } else {
        #[cfg(not(windows))]
        run_service_subcommand(&installed_bin, "restart-service", config_path).await?;
    }

    Ok(UpdateOutcome::Updated {
        previous_version: CURRENT_VERSION.to_string(),
        installed_version,
        binary_path: installed_bin,
        method,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_v_prefix_and_ordering() {
        assert!(is_newer_version("0.1.0", "0.2.0"));
        assert!(is_newer_version("v0.1.0", "v0.2.0"));
        assert!(is_newer_version("0.2.0", "0.2.1"));
        assert!(is_newer_version("0.9.9", "1.0.0"));
        assert!(is_newer_version("0.2.0", "0.10.0"));

        assert!(!is_newer_version("0.2.0", "0.2.0"));
        assert!(!is_newer_version("0.2.0", "v0.2.0"));
        assert!(!is_newer_version("0.2.1", "0.2.0"));
        assert!(!is_newer_version("1.0.0", "0.9.9"));
        assert!(!is_newer_version("invalid", "0.2.0"));
        assert!(!is_newer_version("0.2.0", "invalid"));
    }

    #[test]
    fn sha256sums_parser_matches_standard_and_binary_mode_entries() {
        let mac_hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let lin_hash = "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789";
        let win_hash = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

        let sums = format!(
            "# Aggregate Host release checksums\n\
             {mac_hash}  aggregate-host-aarch64-apple-darwin.tar.gz\n\
             {lin_hash} *./release-assets/aggregate-host-x86_64-unknown-linux-gnu.tar.gz\n\
             {win_hash}  aggregate-host-x86_64-pc-windows-msvc.zip\n\
             shortbadhash  aggregate-host-bad.tar.gz\n"
        );

        assert_eq!(
            parse_sha256sums_for_asset(&sums, "aggregate-host-aarch64-apple-darwin.tar.gz"),
            Some(mac_hash.to_string())
        );
        assert_eq!(
            parse_sha256sums_for_asset(&sums, "aggregate-host-x86_64-unknown-linux-gnu.tar.gz"),
            Some(lin_hash.to_ascii_lowercase())
        );
        assert_eq!(
            parse_sha256sums_for_asset(&sums, "aggregate-host-x86_64-pc-windows-msvc.zip"),
            Some(win_hash.to_string())
        );
        assert_eq!(
            parse_sha256sums_for_asset(&sums, "aggregate-host-bad.tar.gz"),
            None
        );
        assert_eq!(
            parse_sha256sums_for_asset(&sums, "aggregate-host-missing.tar.gz"),
            None
        );
    }

    #[test]
    fn parses_binary_version_stdout() {
        assert_eq!(
            parse_binary_version_output("aggregate-host 0.2.0\n"),
            Some("0.2.0".to_string())
        );
        assert_eq!(
            parse_binary_version_output("aggregate-host v1.3.4-rc1"),
            Some("1.3.4".to_string())
        );
        assert_eq!(parse_binary_version_output("no version here"), None);
    }
}
