use super::{fresh, key_path, load_host_key, unprivileged, Network, Sessions};
use crate::{
    cloud::is_hex,
    config::{HostConfig, SshSettings},
    crypto::{generate_random_hex, parse_pubkey_hex},
    nostr_signal::{now_unix_ms, NostrSignalPool, SignalPayload, SshClient},
};
use anyhow::{ensure, Context, Result};
use fs2::FileExt;
use russh::keys::ssh_key::HashAlg;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

const ENROLL_TTL: Duration = Duration::from_secs(300);
const LIMIT: usize = 32;

#[derive(Clone, Serialize, Deserialize)]
struct Grant {
    client: SshClient,
    id: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct Grants {
    owner: String,
    host: String,
    epoch: String,
    entries: Vec<Grant>,
}

struct Pending {
    code: String,
    request: String,
    created: Instant,
}

pub(super) struct Access {
    grants: Grants,
    path: PathBuf,
    _lock: File,
    pending: HashMap<String, Pending>,
    challenge: String,
    public_key: String,
    fingerprint: String,
    pub config: Arc<russh::server::Config>,
    pub network: Network,
}

pub fn enable(cfg: &mut HostConfig, path: &Path) -> Result<()> {
    ensure!(unprivileged(), "SSH requires an ordinary account");
    super::ensure_host_key(path)?;
    cfg.ssh = Some(SshSettings {
        owner: cfg.owner_pubkey.clone(),
        epoch: generate_random_hex(16),
    });
    Ok(())
}

impl Access {
    pub fn load(cfg: &HostConfig, path: &Path, settings: &SshSettings) -> Result<Self> {
        ensure!(
            unprivileged() && settings.owner == cfg.owner_pubkey && is_hex(&settings.epoch, 32),
            "invalid SSH owner or privileged account"
        );
        let key = load_host_key(&key_path(path))?;
        let public_key = key.public_key().to_openssh()?;
        let fingerprint = key.public_key().fingerprint(HashAlg::Sha256).to_string();
        let network = Network::load(path, cfg.ice_servers.clone())?;
        let lock = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path.with_extension("ssh-lock"))?;
        lock.try_lock_exclusive()
            .context("another host is managing SSH")?;
        let path = path.with_extension("ssh-clients.json");
        let mut grants = Grants {
            owner: cfg.owner_pubkey.clone(),
            host: cfg.host_pubkey.clone(),
            epoch: settings.epoch.clone(),
            entries: Vec::new(),
        };
        if path.try_exists()? {
            let stored: Grants = serde_json::from_str(&super::secret_text(&path, 64 * 1024)?)?;
            if stored.host == grants.host
                && stored.owner == grants.owner
                && stored.epoch == grants.epoch
            {
                ensure!(
                    stored.entries.len() <= LIMIT
                        && stored.entries.iter().all(|g| is_hex(&g.id, 32)
                            && is_hex(&g.client.pubkey, 64)
                            && valid_name(&g.client.name)),
                    "invalid SSH grant file"
                );
                grants = stored;
            }
        }
        Ok(Self {
            grants,
            path,
            _lock: lock,
            pending: HashMap::new(),
            challenge: generate_random_hex(16),
            public_key,
            fingerprint,
            config: crate::ssh_shell::config(key),
            network,
        })
    }

    pub fn permits(&self, sender: &str, id: &str) -> bool {
        self.grants
            .entries
            .iter()
            .any(|g| g.client.pubkey == sender && g.id == id)
    }

    fn commit(&mut self, grants: Grants) -> Result<()> {
        let mut file =
            tempfile::NamedTempFile::new_in(self.path.parent().unwrap_or(Path::new(".")))?;
        file.write_all(&serde_json::to_vec(&grants)?)?;
        file.as_file().sync_all()?;
        file.persist(&self.path)?;
        self.grants = grants;
        self.challenge = generate_random_hex(16);
        Ok(())
    }

    fn prune(&mut self) {
        self.pending.retain(|_, p| p.created.elapsed() < ENROLL_TTL);
    }

    fn enroll(&mut self, sender: &str, request: String) -> Option<SignalPayload> {
        if sender == self.grants.owner
            || sender == self.grants.host
            || !is_hex(sender, 64)
            || parse_pubkey_hex(sender).is_err()
            || !is_hex(&request, 32)
        {
            return None;
        }
        self.prune();
        let grant_id = self
            .grants
            .entries
            .iter()
            .find(|g| g.client.pubkey == sender)
            .map(|g| g.id.clone());
        let code = if grant_id.is_some() {
            String::new()
        } else {
            if self.pending.len() >= LIMIT && !self.pending.contains_key(sender) {
                return None;
            }
            if self
                .pending
                .get(sender)
                .is_none_or(|p| p.request != request)
            {
                let code = generate_random_hex(6);
                if self.pending.values().any(|p| p.code == code) {
                    return None;
                }
                self.pending.insert(
                    sender.to_owned(),
                    Pending {
                        code,
                        request: request.clone(),
                        created: Instant::now(),
                    },
                );
            }
            self.pending.get(sender)?.code.clone()
        };
        Some(SignalPayload::SshEnrollment {
            v: 1,
            request_id: request,
            code,
            host_key: self.public_key.clone(),
            grant_id,
            ts: now_unix_ms(),
        })
    }

    fn change(
        &mut self,
        action: &str,
        challenge: Option<&str>,
        code: Option<&str>,
        name: Option<&str>,
        client: Option<&str>,
    ) -> Result<Option<String>> {
        ensure!(
            challenge == Some(&self.challenge),
            "Access changed. Refresh and try again."
        );
        self.prune();
        let mut next = self.grants.clone();
        match action {
            "approve" => {
                let name = name
                    .filter(|s| valid_name(s))
                    .context("Enter a computer name.")?;
                let code = code
                    .filter(|s| is_hex(s, 12))
                    .context("Invalid approval code.")?;
                let pk = self
                    .pending
                    .iter()
                    .find(|(_, p)| p.code == code)
                    .map(|(pk, _)| pk.clone())
                    .context("Code expired or unknown. Check the connecting computer.")?;
                ensure!(next.entries.len() < LIMIT, "Remove a computer first.");
                next.entries.push(Grant {
                    client: SshClient {
                        pubkey: pk.clone(),
                        name: name.into(),
                    },
                    id: generate_random_hex(16),
                });
                self.commit(next)
                    .map_err(|_| anyhow::anyhow!("Could not save SSH access."))?;
                self.pending.remove(&pk);
            }
            "revoke" | "disconnect" => {
                let pk = client.context("Missing computer.")?;
                ensure!(
                    next.entries.iter().any(|g| g.client.pubkey == pk),
                    "Unknown computer."
                );
                if action == "revoke" {
                    next.entries.retain(|g| g.client.pubkey != pk);
                    self.commit(next)
                        .map_err(|_| anyhow::anyhow!("Could not save SSH access."))?;
                } else {
                    self.challenge = generate_random_hex(16);
                }
                return Ok(Some(pk.into()));
            }
            _ => anyhow::bail!("Unknown SSH action."),
        }
        Ok(None)
    }
}

fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && name.chars().count() <= 48 && !name.chars().any(char::is_control)
}

impl Sessions {
    pub async fn control(&mut self, pool: &NostrSignalPool, sender: &str, payload: SignalPayload) {
        let Some(access) = self.access.as_mut() else {
            return;
        };
        match payload {
            SignalPayload::SshEnroll {
                v: 1,
                request_id,
                ts,
            } if fresh(ts) => {
                if let Some(reply) = access.enroll(sender, request_id) {
                    let _ = pool.publish_payload_to(sender, &reply, vec![]);
                }
            }
            SignalPayload::SshManage {
                v: 1,
                request_id,
                action,
                challenge,
                code,
                name,
                client,
                ts,
            } if sender == access.grants.owner && fresh(ts) && is_hex(&request_id, 32) => {
                let mut error = None;
                if action != "list" {
                    match access.change(
                        &action,
                        challenge.as_deref(),
                        code.as_deref(),
                        name.as_deref(),
                        client.as_deref(),
                    ) {
                        Ok(Some(pk)) if self.active_client() == Some(&pk) => {
                            self.end_session().await
                        }
                        Err(err) => error = Some(err.to_string()),
                        _ => {}
                    }
                }
                let access = self.access.as_ref().unwrap();
                let _ = pool.publish_payload(
                    &SignalPayload::SshAccess {
                        v: 1,
                        request_id,
                        challenge: access.challenge.clone(),
                        fingerprint: access.fingerprint.clone(),
                        clients: access
                            .grants
                            .entries
                            .iter()
                            .map(|g| g.client.clone())
                            .collect(),
                        active: self.connected().map(str::to_string),
                        error,
                        ts: now_unix_ms(),
                    },
                    vec![],
                );
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{generate_secret_key_hex, pubkey_hex_from_secret};

    fn identity() -> String {
        pubkey_hex_from_secret(&generate_secret_key_hex()).unwrap()
    }

    fn pending(access: &mut Access, device: &str) -> String {
        let msg = access.enroll(device, generate_random_hex(16)).unwrap();
        let SignalPayload::SshEnrollment {
            code,
            grant_id: None,
            ..
        } = msg
        else {
            panic!("expected an approval code")
        };
        code
    }

    #[test]
    fn only_explicit_approval_grants_this_device_access_to_this_host() {
        if !unprivileged() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.toml");
        let owner = identity();
        let device = identity();
        let mut host = HostConfig::setup_or_update(&path, &owner, None, None, &[]).unwrap();
        assert!(Sessions::new(&host, &path).access.is_none());
        enable(&mut host, &path).unwrap();
        host.save(&path).unwrap();
        let mut access = Access::load(&host, &path, host.ssh.as_ref().unwrap()).unwrap();
        let code = pending(&mut access, &device);
        assert!(!access.permits(&device, &code));
        let challenge = access.challenge.clone();
        let approve = |access: &mut Access, token: &str| {
            access.change(
                "approve",
                Some(token),
                Some(&code),
                Some("Workstation"),
                None,
            )
        };
        assert!(approve(&mut access, "old").is_err());
        approve(&mut access, &challenge).unwrap();
        assert!(approve(&mut access, &challenge).is_err());
        let grant = access.grants.entries[0].id.clone();
        assert!(access.permits(&device, &grant));
        assert!(!access.permits(&identity(), &grant));
        assert!(!access.permits(&owner, &grant));
        assert!(!access.permits(&device, &generate_random_hex(16)));
        let current = access.challenge.clone();
        access
            .change("revoke", Some(&current), None, None, Some(&device))
            .unwrap();
        assert!(!access.permits(&device, &grant));
        let current = access.challenge.clone();
        assert!(approve(&mut access, &current).is_err());
        let second = pending(&mut access, &device);
        access
            .change(
                "approve",
                Some(&current),
                Some(&second),
                Some("Laptop"),
                None,
            )
            .unwrap();
        assert!(!access.permits(&device, &grant));
        drop(access);
        let new_owner = HostConfig::setup_or_update(&path, &identity(), None, None, &[]).unwrap();
        assert!(new_owner.ssh.is_none());
        enable(&mut host, &path).unwrap();
        let access = Access::load(&host, &path, host.ssh.as_ref().unwrap()).unwrap();
        assert!(access.grants.entries.is_empty());
    }

    #[test]
    fn expired_codes_and_unreadable_grants_fail_closed() {
        if !unprivileged() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.toml");
        let mut host = HostConfig::setup_or_update(&path, &identity(), None, None, &[]).unwrap();
        enable(&mut host, &path).unwrap();
        let mut access = Access::load(&host, &path, host.ssh.as_ref().unwrap()).unwrap();
        let device = identity();
        let code = pending(&mut access, &device);
        access.pending.get_mut(&device).unwrap().created -= ENROLL_TTL;
        let challenge = access.challenge.clone();
        assert!(access
            .change("approve", Some(&challenge), Some(&code), Some("Test"), None)
            .is_err());
        assert!(access.grants.entries.is_empty());
        std::fs::write(&access.path, b"unreadable").unwrap();
        drop(access);
        assert!(Sessions::new(&host, &path).access.is_none());
    }
}
