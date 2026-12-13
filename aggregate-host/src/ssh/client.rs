use super::*;
use crate::{
    config::{default_stun_servers, normalize_relays},
    crypto::{
        generate_secret_key_hex, nip44_conversation_key, parse_pubkey_hex, pubkey_hex_from_secret,
    },
};
use russh::keys::{ssh_key::HashAlg, PublicKey};
use serde::{Deserialize, Serialize};
use std::{fs, os::unix::fs::DirBuilderExt};

#[derive(Serialize, Deserialize)]
struct Profile {
    client: String,
    grant_id: String,
    file_store: bool,
    relays: Vec<String>,
    network_config: PathBuf,
}

fn directory() -> Result<PathBuf> {
    let path = dirs::home_dir()
        .context("missing home directory")?
        .join(".ssh/aggregate");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&path)?;
    for dir in [&path, path.parent().unwrap()] {
        let meta = dir.symlink_metadata()?;
        ensure!(
            meta.is_dir()
                && meta.uid() == unsafe { libc::geteuid() }
                && meta.permissions().mode() & 0o022 == 0,
            "SSH directories must be owned by this user and private from other writers"
        );
    }
    Ok(path)
}

fn write_file(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    let mut file = tempfile::NamedTempFile::new_in(path.parent().context("invalid file path")?)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    if replace {
        file.persist(path)?;
    } else {
        file.persist_noclobber(path)?;
    }
    Ok(())
}

const SERVICE: &str = "org.agnostr.aggregate.ssh.client";

#[cfg(target_os = "macos")]
fn system_key(host: &str, create: bool) -> Result<Zeroizing<String>> {
    use security_framework::passwords::{get_generic_password, set_generic_password};
    match get_generic_password(SERVICE, host) {
        Ok(bytes) => Ok(Zeroizing::new(
            String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("invalid device key"))?,
        )),
        Err(err) if create && err.code() == -25300 => {
            let key = Zeroizing::new(generate_secret_key_hex());
            set_generic_password(SERVICE, host, key.as_bytes())?;
            Ok(key)
        }
        Err(err) => Err(err.into()),
    }
}

#[cfg(target_os = "linux")]
fn system_key(host: &str, create: bool) -> Result<Zeroizing<String>> {
    use std::process::{Command, Stdio};
    let attrs = ["application", SERVICE, "host", host];
    let result = Command::new("/usr/bin/secret-tool")
        .arg("lookup")
        .args(attrs)
        .stdin(Stdio::null())
        .output()
        .context("install libsecret-tools or explicitly enroll with --file-store")?;
    if result.status.success() {
        let mut key = Zeroizing::new(
            String::from_utf8(result.stdout).map_err(|_| anyhow::anyhow!("invalid device key"))?,
        );
        let len = key.trim_end().len();
        key.truncate(len);
        return Ok(key);
    }
    ensure!(
        create && result.status.code() == Some(1) && result.stderr.is_empty(),
        "unlock Secret Service before using SSH"
    );
    let key = Zeroizing::new(generate_secret_key_hex());
    let mut proc = Command::new("/usr/bin/secret-tool")
        .args(["store", "--label=Aggregate SSH client"])
        .args(attrs)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()?;
    proc.stdin.take().unwrap().write_all(key.as_bytes())?;
    ensure!(proc.wait()?.success(), "could not save SSH device key");
    Ok(key)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn system_key(_: &str, _: bool) -> Result<Zeroizing<String>> {
    bail!("system storage unavailable")
}

fn device_key(dir: &Path, host: &str, file_store: bool, create: bool) -> Result<Zeroizing<String>> {
    if !file_store {
        return system_key(host, create);
    }
    let path = dir.join(format!("{host}.device"));
    if create && !path.try_exists()? {
        let key = Zeroizing::new(generate_secret_key_hex());
        write_file(&path, key.as_bytes(), false)?;
    }
    secret_text(&path, 64)
}

fn valid_alias(alias: &str) -> bool {
    (1..=63).contains(&alias.len())
        && alias.as_bytes()[0].is_ascii_alphanumeric()
        && alias
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

fn safe_path(path: &Path) -> Result<&str> {
    let text = path.to_str().context("use UTF-8 paths for OpenSSH")?;
    ensure!(
        path.is_absolute()
            && !text
                .chars()
                .any(|c| c.is_control() || "'\"%\\$#\x60".contains(c)),
        "choose a simple absolute path for the SSH executable and home directory"
    );
    Ok(text)
}

fn install(dir: &Path, host: &str, alias: &str, host_key: &str, profile: &Profile) -> Result<()> {
    ensure!(
        is_hex(host, 64) && valid_alias(alias),
        "invalid SSH host or alias"
    );
    let binary = std::env::current_exe()?;
    let executable = safe_path(&binary)?;
    let known = dir.join(format!("{host}.known_hosts"));
    let pin = format!("aggregate-{host} {host_key}\n");
    if known.try_exists()? {
        ensure!(
            *secret_text(&known, 2048)? == pin,
            "SSH host key changed. Verify it on the destination before replacing the pin."
        );
    } else {
        write_file(&known, pin.as_bytes(), false)?;
    }

    let alias_path = dir.join(format!("{}.conf", alias.to_ascii_lowercase()));
    let block = format!(
        "Host {alias}
    HostName aggregate-{host}
    HostKeyAlias aggregate-{host}
    User aggregate
    UserKnownHostsFile \"{}\"
    GlobalKnownHostsFile /dev/null
    StrictHostKeyChecking yes
    UpdateHostKeys no
    VerifyHostKeyDNS no
    CheckHostIP no
    IdentityAgent none
    IdentityFile none
    PubkeyAuthentication no
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    ForwardAgent no
    ForwardX11 no
    ClearAllForwardings yes
    ControlPath none
    BatchMode yes
    RequestTTY force
    ProxyCommand '{executable}' ssh-proxy --host {host}
Host *
",
        safe_path(&known)?
    );
    let config = dir.parent().unwrap().join("config");
    let existing = if config.try_exists()? {
        let metadata = config.symlink_metadata()?;
        ensure!(
            metadata.is_file()
                && metadata.uid() == unsafe { libc::geteuid() }
                && metadata.permissions().mode() & 0o022 == 0,
            "refusing to edit an unsafe or symlinked SSH config"
        );
        fs::read_to_string(&config)?
    } else {
        String::new()
    };
    let include = format!("Include \"{}\"", safe_path(&alias_path)?);
    ensure!(
        !existing.lines().any(|line| {
            let mut words = line.split_whitespace();
            words.next().is_some_and(|k| k.eq_ignore_ascii_case("host"))
                && words.any(|word| word.trim_matches('"').eq_ignore_ascii_case(alias))
        }),
        "SSH alias already exists in your config. Choose another alias."
    );
    if alias_path.try_exists()? {
        ensure!(
            *secret_text(&alias_path, 8192)? == block,
            "alias already configured differently. Choose a different alias."
        );
    } else {
        write_file(&alias_path, block.as_bytes(), false)?;
    }
    write_file(
        &dir.join(format!("{host}.json")),
        &serde_json::to_vec(profile)?,
        true,
    )?;
    if !existing.lines().any(|line| line == include) {
        write_file(
            &config,
            format!("{include}\n{existing}").as_bytes(),
            config.try_exists()?,
        )?;
    }
    Ok(())
}

pub async fn enroll(
    cfg: &Path,
    host: String,
    alias: String,
    fingerprint: String,
    file_store: bool,
    relays: Vec<String>,
) -> Result<()> {
    ensure!(
        unprivileged() && valid_alias(&alias),
        "use an ordinary account and a simple SSH alias"
    );
    let host = parse_pubkey_hex(&host)?;
    let dir = directory()?;
    let mut secret = device_key(&dir, &host, file_store, true)?;
    let client = pubkey_hex_from_secret(&secret)?;
    let key = nip44_conversation_key(&secret, &host)?;
    let relays = normalize_relays(&relays);
    let (pool, mut inbound, _workers) = NostrSignalPool::start(
        relays.clone(),
        std::mem::take(&mut *secret),
        client.clone(),
        host.clone(),
        key,
    );
    let request = generate_random_hex(16);
    let mut interval = tokio::time::interval(Duration::from_secs(2));
    let mut printed = None;
    let mut deadline = tokio::time::Instant::now() + CONNECT;
    loop {
        let signal = tokio::select! {
            _ = tokio::time::sleep_until(deadline) => {
                bail!("SSH approval timed out. Check the host key, local SSH setting and signaling relays.");
            }
            _ = interval.tick() => {
                let request = SignalPayload::SshEnroll {
                    v: 1,
                    request_id: request.clone(),
                    ts: now_unix_ms(),
                };
                pool.publish_payload(&request, vec![])?;
                continue;
            }
            msg = inbound.recv() => msg.context("no signaling relays")?,
        };
        if !signal.is_owner || signal.sender_pubkey != host {
            continue;
        }
        let SignalPayload::SshEnrollment {
            v: 1,
            request_id,
            code,
            host_key,
            grant_id,
            ts,
        } = signal.payload
        else {
            continue;
        };
        if request_id != request || !fresh(ts) {
            continue;
        }
        let public = PublicKey::from_openssh(&host_key)?;
        ensure!(
            public.algorithm() == Algorithm::Ed25519 && !host_key.contains(['\r', '\n']),
            "invalid SSH host key"
        );
        let actual = public.fingerprint(HashAlg::Sha256).to_string();
        ensure!(fingerprint == actual, "SSH fingerprint does not match");
        if let Some(grant_id) = grant_id {
            ensure!(is_hex(&grant_id, 32), "invalid device grant");
            let profile = Profile {
                client,
                grant_id,
                file_store,
                relays,
                network_config: std::path::absolute(cfg)?,
            };
            install(&dir, &host, &alias, &public.to_openssh()?, &profile)?;
            println!("Approved. Run ssh {alias}");
            return Ok(());
        }
        ensure!(is_hex(&code, 12), "invalid approval code");
        if printed.is_none() {
            println!("Enter this code in Aggregate → Computers → SSH on a signed-in computer within five minutes.");
            println!("Approval code: {code}");
            std::io::stdout().flush()?;
            printed = Some(code);
            deadline = tokio::time::Instant::now() + Duration::from_secs(300);
        } else {
            ensure!(
                printed.as_ref() == Some(&code),
                "request changed or expired. Enroll again."
            );
        }
    }
}

async fn wait_for_answer(
    pool: &NostrSignalPool,
    inbound: &mut mpsc::Receiver<InboundSignal>,
    host: &str,
    sid: &str,
    payload: &SignalPayload,
) -> Result<(String, Option<String>)> {
    let mut retries = tokio::time::interval(Duration::from_secs(2));
    loop {
        let signal = tokio::select! {
            _ = retries.tick() => {
                pool.publish_payload(payload, vec![])?;
                continue;
            }
            msg = inbound.recv() => msg.context("no signaling relays")?,
        };
        if !signal.is_owner || signal.sender_pubkey != host {
            continue;
        }
        match signal.payload {
            SignalPayload::SshAnswer {
                v: 1,
                session_id,
                sdp,
                relay_nonce,
                ts,
            } if session_id == sid && fresh(ts) => {
                return Ok((sdp, relay_nonce));
            }
            SignalPayload::SshBusy {
                v: 1,
                session_id,
                ts,
            } if session_id == sid && fresh(ts) => {
                bail!("an SSH session is already active on this host");
            }
            _ => {}
        }
    }
}

async fn connect(
    host: &str,
    dir: &Path,
    profile: Profile,
    pc: &mut Option<RTCPeerConnection>,
) -> Result<Transport> {
    let mut secret = device_key(dir, host, profile.file_store, false)?;
    let client = pubkey_hex_from_secret(&secret)?;
    ensure!(
        client == profile.client && client != host,
        "wrong SSH device key"
    );
    let key = nip44_conversation_key(&secret, host)?;
    let network = Network::load(&profile.network_config, default_stun_servers())?;
    let (pool, mut inbound, workers) = NostrSignalPool::start(
        profile.relays,
        std::mem::take(&mut *secret),
        client.clone(),
        host.to_owned(),
        key,
    );
    let mut direct = None;
    let mut sdp = String::new();
    if !network.relay_only {
        let rtc = pc.insert(network.peer().await?);
        let dc = rtc.create_data_channel(LABEL, None).await?;
        direct = Some(Wire::attach(dc).await);
        sdp = gather(rtc, rtc.create_offer(None).await?).await?;
    }
    let sid = generate_random_hex(16);
    let payload = SignalPayload::SshOffer {
        v: 1,
        session_id: sid.clone(),
        grant_id: profile.grant_id,
        relay: network.relay_id(),
        sdp,
        ts: now_unix_ms(),
    };
    let (answer, nonce) = timeout(
        CONNECT,
        wait_for_answer(&pool, &mut inbound, host, &sid, &payload),
    )
    .await
    .context("SSH host unavailable or device access revoked")??;
    drop(pool);
    drop(workers);
    if !answer.is_empty() {
        ensure!(data_only(&answer), "invalid SSH answer");
        let wire = direct.context("unexpected WebRTC answer")?;
        pc.as_ref()
            .context("missing peer")?
            .set_remote_description(RTCSessionDescription::answer(answer)?)
            .await?;
        let wait = if nonce.is_some() {
            Duration::from_secs(7)
        } else {
            CONNECT
        };
        if let Ok(opened) = timeout(wait, wire.open()).await {
            opened?;
            wire.dc.send(&Bytes::from_static(&[2])).await?;
            return Ok(Transport::Direct(wire));
        }
    }
    ensure!(!network.turn_only, "TURN failed");
    let nonce = nonce.context("no direct connection or shared fallback relay")?;
    let relay = timeout(
        CONNECT,
        Relay::connect(&network, &key, &client, host, &sid, &nonce, false),
    )
    .await??;
    Ok(Transport::Relayed(Box::new(relay)))
}

async fn bridge(transport: Transport, pc: Option<&RTCPeerConnection>) -> Result<()> {
    // A separate thread lets the proxy exit while the terminal is blocked on stdin.
    let (reader, mut writer) = io::duplex(CHUNK * 2);
    let runtime = tokio::runtime::Handle::current();
    std::thread::spawn(move || {
        let mut src = std::io::stdin().lock();
        let mut buf = [0; CHUNK];
        while let Ok(n) = src.read(&mut buf) {
            if n == 0 || runtime.block_on(writer.write_all(&buf[..n])).is_err() {
                break;
            }
        }
    });
    transport.pump(pc, reader, io::stdout()).await
}

pub async fn proxy(host: String) -> Result<()> {
    ensure!(unprivileged(), "run as an ordinary user");
    let host = parse_pubkey_hex(&host)?;
    let dir = directory()?;
    let profile: Profile =
        serde_json::from_str(&secret_text(&dir.join(format!("{host}.json")), 16384)?)?;
    let mut hangup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())?;
    let mut pc = None;
    let run = async {
        let transport = connect(&host, &dir, profile, &mut pc).await?;
        bridge(transport, pc.as_ref()).await
    };
    let result = tokio::select! {
        result = run => result,
        _ = hangup.recv() => Ok(()),
    };
    if let Some(pc) = pc {
        let _ = timeout(Duration::from_secs(2), pc.close()).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn aliases_cannot_add_ssh_directives() {
        for bad in ["*.local", "-bad", "name\nHost *", "bad;", "a b", "x/y", ""] {
            assert!(!valid_alias(bad));
        }
        assert!(valid_alias("office-pc"));
    }
}
