#![cfg(unix)]

// Loopback relay for the test only. Forwards signed Nostr events unchanged;
// the production peers must still encrypt, verify, and filter each event.
use futures_util::{SinkExt, StreamExt};
use k256::schnorr::SigningKey;
use serde_json::{json, Value};
use std::{io::Write, os::unix::fs::PermissionsExt, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::AsyncWriteExt, net::TcpListener, process::Command, sync::broadcast, time::timeout,
};
use tokio_tungstenite::{accept_async, tungstenite::Message};

const BIN: &str = env!("CARGO_BIN_EXE_aggregate-host");

async fn run(cmd: &mut Command) -> std::process::Output {
    timeout(Duration::from_secs(35), cmd.kill_on_drop(true).output())
        .await
        .expect("command timeout")
        .expect("spawn command")
}

fn secret_file(path: &Path) -> String {
    let key = SigningKey::random(&mut rand::rngs::OsRng);
    let mut f = tempfile::NamedTempFile::new_in(path.parent().unwrap()).unwrap();
    f.write_all(hex::encode(key.to_bytes()).as_bytes()).unwrap();
    f.persist(path).unwrap();
    hex::encode(key.verifying_key().to_bytes())
}

fn check(o: std::process::Output) -> Vec<u8> {
    assert!(
        o.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    );
    o.stdout
}

#[tokio::test]
async fn openssh_over_signed_aggregate_relay() {
    // Refuse to launch a shell at all if this test suite runs as root.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let cfg = temp.path().join("isolated.toml");
    let owner_file = temp.path().join("test-owner");
    let owner = secret_file(&owner_file);
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let relay = format!("ws://{}", server.local_addr().unwrap());
    let relay_task = tokio::spawn(async move {
        let (tx, _) = broadcast::channel::<Value>(128);
        while let Ok((socket, _)) = server.accept().await {
            let mut rx = tx.subscribe();
            let tx = tx.clone();
            tokio::spawn(async move {
                let Ok(socket) = accept_async(socket).await else {
                    return;
                };
                let (mut out, mut incoming) = socket.split();
                let mut sub = None;
                loop {
                    tokio::select! {
                        msg = incoming.next() => {
                            match msg {
                                Some(Ok(Message::Text(s))) => if let Ok(v) = serde_json::from_str::<Value>(&s) {
                                    match v[0].as_str() {
                                        Some("REQ") => sub = v[1].as_str().map(str::to_owned),
                                        Some("EVENT") => { let _ = tx.send(v[1].clone()); },
                                        _ => (),
                                    }
                                },
                                Some(Ok(Message::Ping(b))) => if out.send(Message::Pong(b)).await.is_err() { break },
                                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                                _ => (),
                            }
                        }
                        Ok(ev) = rx.recv() => {
                            if let Some(id) = &sub {
                                if out.send(Message::Text(json!(["EVENT",id,ev]).to_string())).await.is_err() { break; }
                            }
                        }
                    }
                }
            });
        }
    });
    check(
        run(Command::new(BIN)
            .arg("--config")
            .arg(&cfg)
            .args(["setup", "--owner", &owner, "--relay", &relay]))
        .await,
    );
    let mut config: toml::Value = toml::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
    config["ssh_enabled"] = true.into();
    config["ice_servers"] =
        toml::Value::Array(vec![toml::Value::String("stun:127.0.0.1:9".into())]);
    std::fs::write(&cfg, toml::to_string(&config).unwrap()).unwrap();
    let host = config["host_pubkey"].as_str().unwrap();
    let known = temp.path().join("known-hosts");
    let entry = check(
        run(Command::new(BIN)
            .arg("--config")
            .arg(&cfg)
            .arg("ssh-host-key"))
        .await,
    );
    std::fs::write(&known, &entry).unwrap();
    assert_eq!(
        entry,
        check(
            run(Command::new(BIN)
                .arg("--config")
                .arg(&cfg)
                .arg("ssh-host-key"))
            .await
        )
    );
    assert_eq!(
        std::fs::metadata(cfg.with_extension("ssh_ed25519"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    let log = std::fs::File::create(temp.path().join("daemon.log")).unwrap();
    let mut daemon = Command::new(BIN)
        .arg("--config")
        .arg(&cfg)
        .arg("run")
        .stdout(Stdio::null())
        .stderr(log)
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let q = shell_words;
    let proxy = format!("{} ssh-proxy --host {host} --owner-key-file {} --relay {relay} --ice-server stun:127.0.0.1:9",
        q(BIN), q(owner_file.to_str().unwrap()));
    let mut client = Command::new("ssh")
        .args([
            "-F",
            "/dev/null",
            "-tt",
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "GlobalKnownHostsFile=/dev/null",
            "-o",
            "NumberOfPasswordPrompts=0",
            "-o",
            "IdentityAgent=none",
            "-o",
            "LogLevel=ERROR",
            "-o",
        ])
        .arg(format!("UserKnownHostsFile={}", known.display()))
        .arg("-o")
        .arg(format!("ProxyCommand={proxy}"))
        .arg(format!("aggregate@aggregate-{host}"))
        .env("TERM", "xterm")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdin = client.stdin.take().unwrap();
    stdin
        .write_all(b"printf 'AGGREGATE_%s\\n' 'SSH_OK'; exit 17\n")
        .await
        .unwrap();
    // Keep the client input open until the shell exits rather than sending EOF early.
    let result = timeout(Duration::from_secs(40), client.wait_with_output()).await;
    drop(stdin);
    daemon.kill().await.unwrap();
    relay_task.abort();
    let result = result.expect("OpenSSH round trip timed out").unwrap();
    let stdout = String::from_utf8_lossy(&result.stdout);
    assert_eq!(
        result.status.code(),
        Some(17),
        "stdout={stdout}\nstderr={}\ndaemon={}",
        String::from_utf8_lossy(&result.stderr),
        std::fs::read_to_string(temp.path().join("daemon.log")).unwrap()
    );
    assert!(
        stdout.lines().any(|l| l.trim() == "AGGREGATE_SSH_OK"),
        "{stdout}"
    );
}

fn shell_words(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}
