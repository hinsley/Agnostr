use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

use crate::crypto::{generate_device_id, generate_secret_key_hex, parse_pubkey_hex, pubkey_hex_from_secret, encode_npub};

pub const DEFAULT_RELAYS: &[&str] = &[
    "wss://offchain.pub",
    "wss://nos.lol",
    "wss://nostr.mom",
    "wss://relay.damus.io",
    "wss://relay.fundstr.me",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostConfig {
    /// Owner's 64-char lowercase hex x-only Nostr public key.
    pub owner_pubkey: String,
    /// Persistent host 64-char lowercase hex secret key (0600 on Unix).
    pub host_secret_key: String,
    /// Persistent host 64-char lowercase hex x-only public key.
    pub host_pubkey: String,
    /// Stable device identifier included in Nostr presence tags.
    pub device_id: String,
    /// Human-friendly computer name shown in the Aggregate dashboard.
    pub device_name: String,
    /// Optional 32-char hex pairing token for initial one-shot auto-pairing proof.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pair_token: Option<String>,
    /// Nostr relays used for NIP-44 encrypted signaling.
    #[serde(default = "default_relay_vec")]
    pub relays: Vec<String>,
    /// Optional custom STUN/TURN ICE servers.
    #[serde(default = "default_stun_servers")]
    pub ice_servers: Vec<String>,
    #[serde(default)]
    pub cloud: crate::cloud::CloudConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh: Option<SshSettings>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SshSettings {
    pub owner: String,
    pub epoch: String,
}

fn default_relay_vec() -> Vec<String> {
    DEFAULT_RELAYS.iter().map(|s| (*s).to_string()).collect()
}

pub(crate) fn default_stun_servers() -> Vec<String> {
    vec![
        "stun:stun.l.google.com:19302".to_string(),
        "stun:stun.cloudflare.com:3478".to_string(),
    ]
}

pub fn default_config_dir() -> Result<PathBuf> {
    let base = dirs::config_dir()
        .ok_or_else(|| anyhow!("Unable to locate OS configuration directory"))?;
    Ok(base.join("agnostr").join("aggregate-host"))
}

pub fn default_config_path() -> Result<PathBuf> {
    Ok(default_config_dir()?.join("config.toml"))
}

pub fn default_device_name() -> String {
    hostname::get()
        .ok()
        .and_then(|s| s.into_string().ok())
        .map(|s| s.trim().trim_end_matches(".local").to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            match std::env::consts::OS {
                "macos" => "My Mac".to_string(),
                "windows" => "My Windows PC".to_string(),
                _ => "My Linux PC".to_string(),
            }
        })
}

pub fn normalize_relays(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for item in raw {
        for part in item.split(',') {
            let trimmed = part.trim().trim_end_matches('/');
            if (trimmed.starts_with("wss://") || trimmed.starts_with("ws://"))
                && !out.iter().any(|existing: &String| existing.eq_ignore_ascii_case(trimmed))
            {
                out.push(trimmed.to_string());
            }
        }
    }
    if out.is_empty() {
        default_relay_vec()
    } else {
        out
    }
}

pub fn normalize_pair_token(raw: Option<&str>) -> Result<Option<String>> {
    let Some(token) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let lower = token.to_ascii_lowercase();
    if lower.len() != 32 || !lower.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(anyhow!(
            "Invalid --pair-token: expected 32 hexadecimal characters"
        ));
    }
    Ok(Some(lower))
}

impl HostConfig {
    pub fn load(path: &Path) -> Result<Self> {
        let raw = fs::read_to_string(path)
            .with_context(|| format!("Failed to read config at {}", path.display()))?;
        let mut cfg: HostConfig = toml::from_str(&raw)
            .with_context(|| format!("Failed to parse TOML config at {}", path.display()))?;
        cfg.owner_pubkey = parse_pubkey_hex(&cfg.owner_pubkey)?;
        cfg.host_pubkey = pubkey_hex_from_secret(&cfg.host_secret_key)?;
        cfg.relays = normalize_relays(&cfg.relays);
        if cfg.ice_servers.is_empty() {
            cfg.ice_servers = default_stun_servers();
        }
        if cfg.device_id.trim().is_empty() {
            cfg.device_id = generate_device_id();
        }
        if cfg.device_name.trim().is_empty() {
            cfg.device_name = default_device_name();
        }
        Ok(cfg)
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)
                .with_context(|| format!("Failed to create config dir {}", parent.display()))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
            }
        }

        let serialized = toml::to_string_pretty(self).context("Failed to serialize config")?;
        // A unique temp file starts private on Unix and is replaced atomically.
        // Never write the host's key to a predictable, initially public temp path.
        use std::io::Write;
        let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
        let mut tmp = tempfile::NamedTempFile::new_in(parent)
            .with_context(|| format!("Failed to create temp config in {}", parent.display()))?;
        tmp.write_all(serialized.as_bytes()).context("Failed to write temp config")?;
        tmp.as_file().sync_all().context("Failed to sync temp config")?;
        tmp.persist(path).with_context(|| format!("Failed to commit config to {}", path.display()))?;
        Ok(())
    }

    pub fn setup_or_update(
        path: &Path,
        owner_input: &str,
        name_override: Option<&str>,
        pair_token_override: Option<&str>,
        relays_override: &[String],
    ) -> Result<Self> {
        let owner_pubkey = parse_pubkey_hex(owner_input)?;
        let pair_token = normalize_pair_token(pair_token_override)?;

        let existing = Self::load(path).ok();
        let ssh = existing
            .as_ref()
            .filter(|cfg| cfg.owner_pubkey == owner_pubkey)
            .and_then(|cfg| cfg.ssh.clone());
        let cloud = existing
            .as_ref()
            .map(|c| c.cloud.clone())
            .unwrap_or_default();
        let (host_secret_key, host_pubkey, device_id, existing_name, existing_relays, existing_ice) =
            if let Some(prev) = existing {
                (
                    prev.host_secret_key,
                    prev.host_pubkey,
                    prev.device_id,
                    Some(prev.device_name),
                    prev.relays,
                    prev.ice_servers,
                )
            } else {
                let sk = generate_secret_key_hex();
                let pk = pubkey_hex_from_secret(&sk)?;
                (
                    sk,
                    pk,
                    generate_device_id(),
                    None,
                    default_relay_vec(),
                    default_stun_servers(),
                )
            };

        let device_name = name_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(64).collect::<String>())
            .or(existing_name)
            .unwrap_or_else(default_device_name);

        let relays = if relays_override.is_empty() {
            existing_relays
        } else {
            normalize_relays(relays_override)
        };

        let cfg = HostConfig {
            owner_pubkey,
            host_secret_key,
            host_pubkey,
            device_id,
            device_name,
            pair_token,
            relays,
            ice_servers: existing_ice,
            cloud,
            ssh,
        };
        cfg.save(path)?;
        Ok(cfg)
    }

    pub fn host_npub(&self) -> Result<String> {
        encode_npub(&self.host_pubkey)
    }

    pub fn owner_npub(&self) -> Result<String> {
        encode_npub(&self.owner_pubkey)
    }
}
