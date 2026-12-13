#![cfg(unix)]

// Loopback relay for the test only. Forwards signed Nostr events unchanged;
// the production peers must still encrypt, verify, and filter each event.
use futures_util::{SinkExt, StreamExt};
#[allow(dead_code)]
#[path = "../src/crypto.rs"]
mod crypto;
#[path = "../examples/ssh_relay.rs"]
mod ssh_relay;
use crypto::{
    generate_random_hex, generate_secret_key_hex, nip44_conversation_key, nip44_decrypt,
    nip44_encrypt, pubkey_hex_from_secret, sign_nostr_event, verify_nostr_event, NostrEvent,
};
use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use std::{io::Write, os::unix::fs::PermissionsExt, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::AsyncWriteExt, net::TcpListener, process::Command, sync::broadcast, time::timeout,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Child,
    time::sleep,
};
use tokio_tungstenite::{accept_async, tungstenite::Message};
use turn::{
    auth::{generate_auth_key, AuthHandler},
    relay::relay_static::RelayAddressGeneratorStatic,
    server::{
        config::{ConnConfig, ServerConfig},
        Server,
    },
};

const BIN: &str = env!("CARGO_BIN_EXE_aggregate-host");

async fn run(cmd: &mut Command) -> std::process::Output {
    timeout(Duration::from_secs(35), cmd.kill_on_drop(true).output())
        .await
        .expect("command timeout")
        .expect("spawn command")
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

async fn signaling() -> String {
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
    drop(relay_task);
    relay
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

struct Fixture {
    _temp: tempfile::TempDir,
    home: PathBuf,
    cfg: PathBuf,
    owner: String,
    host: String,
    relay: String,
}

fn isolated(program: &str, home: &Path) -> Command {
    let mut cmd = Command::new(program);
    cmd.env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("HOME", home)
        .env("SHELL", "/bin/sh")
        .env("TERM", "xterm")
        .env("RUST_LOG", "error")
        .current_dir(home)
        .kill_on_drop(true);
    cmd
}

impl Fixture {
    async fn new(network: &str) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("client");
        let dest = temp.path().join("destination");
        fs::create_dir(&home).unwrap();
        fs::create_dir(&dest).unwrap();
        let cfg = dest.join("config.toml");
        let relay = signaling().await;
        let owner = generate_secret_key_hex();
        let pk = pubkey_hex_from_secret(&owner).unwrap();
        check(
            run(isolated(BIN, &dest)
                .arg("--config")
                .arg(&cfg)
                .args(["setup", "--owner", &pk, "--relay", &relay]))
            .await,
        );
        let config: toml::Value = toml::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
        assert!(config.get("ssh").is_none());
        let host = config["host_pubkey"].as_str().unwrap().to_owned();
        for dir in [&dest, &home] {
            let mut f = tempfile::NamedTempFile::new_in(dir).unwrap();
            f.write_all(network.as_bytes()).unwrap();
            f.persist(dir.join("config.ssh-network.toml")).unwrap();
        }
        Self {
            _temp: temp,
            home,
            cfg,
            owner,
            host,
            relay,
        }
    }

    fn host_cmd(&self, op: &str) -> Command {
        let mut cmd = isolated(BIN, self.cfg.parent().unwrap());
        cmd.arg("--config").arg(&self.cfg).arg(op);
        cmd
    }

    async fn enable(&self) {
        check(run(&mut self.host_cmd("ssh-enable")).await);
        let entry = check(run(&mut self.host_cmd("ssh-host-key")).await);
        assert_eq!(entry, check(run(&mut self.host_cmd("ssh-host-key")).await));
        assert_eq!(
            fs::metadata(self.cfg.with_extension("ssh_ed25519"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    async fn daemon(&self) -> Child {
        let child = self
            .host_cmd("run")
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        sleep(Duration::from_millis(1050)).await;
        child
    }

    async fn manage(&self, sk: &str, mut payload: Value) -> Value {
        let (mut ws, _) = tokio_tungstenite::connect_async(&self.relay).await.unwrap();
        ws.send(Message::Text(
            json!(["REQ", "other-computer", {}]).to_string(),
        ))
        .await
        .unwrap();
        let key = nip44_conversation_key(sk, &self.host).unwrap();
        let id = generate_random_hex(16);
        payload["requestId"] = json!(id);
        payload["type"] = json!("ssh-manage");
        payload["ts"] = json!(now());
        payload["v"] = json!(1);
        let tags = vec![
            vec!["p".into(), self.host.clone()],
            vec!["t".into(), "agnostr-aggregate-v1".into()],
        ];
        let event = sign_nostr_event(
            sk,
            25058,
            tags,
            nip44_encrypt(&payload.to_string(), &key).unwrap(),
            (now() / 1000) as i64,
        )
        .unwrap();
        ws.send(Message::Text(json!(["EVENT", event]).to_string()))
            .await
            .unwrap();
        timeout(Duration::from_secs(2), async {
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let data: Value = serde_json::from_str(&text).unwrap();
                let ev: NostrEvent = serde_json::from_value(data[2].clone()).unwrap();
                if ev.pubkey != self.host || !verify_nostr_event(&ev) {
                    continue;
                }
                let Ok(content) = nip44_decrypt(&ev.content, &key) else {
                    continue;
                };
                let response: Value = serde_json::from_str(&content).unwrap();
                if response["type"] == "ssh-access" && response["requestId"] == id {
                    return response;
                }
            }
            Value::Null
        })
        .await
        .unwrap_or(Value::Null)
    }

    async fn list(&self) -> Value {
        self.manage(&self.owner, json!({"action":"list"})).await
    }

    fn enrollment(&self, fingerprint: &str) -> Command {
        let mut command = isolated(BIN, &self.home);
        command
            .arg("--config")
            .arg(self.home.join("config.toml"))
            .args([
                "ssh-enroll",
                "--file-store",
                "--host",
                &self.host,
                "--relay",
                &self.relay,
                "--fingerprint",
                fingerprint,
            ]);
        command
    }

    async fn enroll(&self) -> Value {
        let info = self.list().await;
        let fingerprint = info["fingerprint"].as_str().unwrap();
        assert!(fingerprint.starts_with("SHA256:"));
        let mut enrollment = self
            .enrollment(fingerprint)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(enrollment.stdout.take().unwrap()).lines();
        let code = timeout(Duration::from_secs(8), async {
            while let Some(line) = lines.next_line().await.unwrap() {
                if let Some(code) = line.strip_prefix("Approval code: ") {
                    return code.to_owned();
                }
            }
            panic!("enrollment stopped before receiving a code");
        })
        .await
        .unwrap();
        let approval = json!({"action":"approve","code":code,"challenge":info["challenge"],"name":"Test laptop"});
        let result = self.manage(&self.owner, approval.clone()).await;
        assert!(result["error"].is_null());
        assert_eq!(result["clients"].as_array().unwrap().len(), 1);
        assert!(self.manage(&self.owner, approval).await["error"].is_string());
        assert!(timeout(Duration::from_secs(8), enrollment.wait())
            .await
            .unwrap()
            .unwrap()
            .success());
        assert_eq!(
            fs::metadata(
                self.home
                    .join(".ssh/aggregate")
                    .join(format!("{}.device", self.host))
            )
            .unwrap()
            .permissions()
            .mode()
                & 0o777,
            0o600
        );
        result
    }

    fn ssh(&self) -> Command {
        self.ssh_with_options(&[])
    }

    fn ssh_with_options(&self, options: &[&str]) -> Command {
        let mut cmd = isolated("/usr/bin/ssh", &self.home);
        cmd.arg("-F")
            .arg(self.home.join(".ssh/config"))
            .args(["-o", "LogLevel=ERROR"])
            .args(options)
            .arg("my-aggregate")
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .stdout(Stdio::piped());
        cmd
    }

    async fn roundtrip(&self) {
        let mut client = self.ssh().spawn().unwrap();
        let mut stdin = client.stdin.take().unwrap();
        // Some shells print the first prompt after the PTY has echoed the input.
        // Start the result on a new line so it stays separate from that prompt.
        stdin
            .write_all(b"printf '\\nAGGREGATE_%s\\n' 'SSH_OK'; exit 17\n")
            .await
            .unwrap();
        let result = timeout(Duration::from_secs(38), client.wait_with_output())
            .await
            .unwrap()
            .unwrap();
        drop(stdin);
        let stdout = String::from_utf8_lossy(&result.stdout);
        assert_eq!(
            result.status.code(),
            Some(17),
            "stdout={stdout} stderr={}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(
            stdout.lines().any(|l| l.trim() == "AGGREGATE_SSH_OK"),
            "stdout={stdout:?}"
        );
    }

    async fn open(&self) -> (Child, i32) {
        let mut client = self.ssh().spawn().unwrap();
        client
            .stdin
            .as_mut()
            .unwrap()
            .write_all(b"printf '\\nSHELL_%s=%s\\n' 'PID' \"$$\"\n")
            .await
            .unwrap();
        let mut stdout = BufReader::new(client.stdout.take().unwrap()).lines();
        let pid = timeout(Duration::from_secs(35), async {
            while let Some(line) = stdout.next_line().await.unwrap() {
                if let Some(pid) = line.trim().strip_prefix("SHELL_PID=") {
                    return pid.parse::<i32>().unwrap();
                }
            }
            panic!("no shell PID");
        })
        .await
        .unwrap();
        assert!(pid > 1);
        (client, pid)
    }
}

async fn wait_for_exit(mut ssh: Child, pid: i32) {
    timeout(Duration::from_secs(10), ssh.wait())
        .await
        .expect("client is still connected")
        .unwrap();
    timeout(Duration::from_secs(5), async {
        while unsafe { libc::kill(pid, 0) } == 0 {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("shell still running");
}

#[tokio::test]
async fn stock_ssh_owner_approval_revocation_and_disconnect() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let f = Fixture::new("stun=[]").await;
    let mut disabled = f.daemon().await;
    assert!(f.list().await.is_null());
    disabled.kill().await.unwrap();
    f.enable().await;
    let mut daemon = f.daemon().await;
    assert!(f
        .manage(&generate_secret_key_hex(), json!({"action":"list"}))
        .await
        .is_null());
    let wrong_fingerprint = format!("SHA256:{}", "a".repeat(43));
    let refused = run(&mut f.enrollment(&wrong_fingerprint)).await;
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("fingerprint does not match"));
    assert!(!f.home.join(".ssh/config").exists());
    let existing = "Host existing\n    User existing-user\n";
    fs::write(f.home.join(".ssh/config"), existing).unwrap();
    let granted = f.enroll().await;
    assert!(fs::read_to_string(f.home.join(".ssh/config"))
        .unwrap()
        .ends_with(existing));
    let pk = &granted["clients"][0]["pubkey"];
    daemon.kill().await.unwrap();
    let mut daemon = f.daemon().await;
    assert_eq!(f.list().await["clients"], granted["clients"]);
    f.roundtrip().await;

    let known = f
        .home
        .join(".ssh/aggregate")
        .join(format!("{}.known_hosts", f.host));
    let pin = fs::read(&known).unwrap();
    let wrong =
        russh::keys::PrivateKey::random(&mut ssh_rand::rng(), russh::keys::Algorithm::Ed25519)
            .unwrap();
    fs::write(
        &known,
        format!(
            "aggregate-{} {}\n",
            f.host,
            wrong.public_key().to_openssh().unwrap()
        ),
    )
    .unwrap();
    let refused = run(&mut f.ssh()).await;
    assert!(!refused.status.success());
    let err = String::from_utf8_lossy(&refused.stderr);
    assert!(err.contains("Host key verification failed"), "{err}");
    fs::write(&known, pin).unwrap();

    let result = run(f.ssh().arg("true")).await;
    assert!(!result.status.success());
    let subsystem = run(f.ssh_with_options(&["-s"]).arg("sftp")).await;
    assert!(!subsystem.status.success());
    let err = String::from_utf8_lossy(&subsystem.stderr);
    assert!(err.contains("subsystem request failed"), "{err}");
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = target.local_addr().unwrap().to_string();
    let forward = run(&mut f.ssh_with_options(&["-W", &address])).await;
    assert!(!forward.status.success());
    let err = String::from_utf8_lossy(&forward.stderr);
    assert!(
        err.contains("open failed") || err.contains("stdio forwarding failed"),
        "{err}"
    );
    assert!(timeout(Duration::from_millis(100), target.accept())
        .await
        .is_err());
    let other_user = run(&mut f.ssh_with_options(&["-l", "different-user"])).await;
    assert!(!other_user.status.success());
    let err = String::from_utf8_lossy(&other_user.stderr);
    assert!(
        err.contains("Permission denied") || err.contains("Too many authentication failures"),
        "{err}"
    );
    let (ssh, pid) = f.open().await;
    sleep(Duration::from_millis(400)).await;
    let status: Value = serde_json::from_str(
        &fs::read_to_string(f.cfg.with_file_name("daemon-status.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(status["ssh_client"], *pk);
    let busy = run(&mut f.ssh()).await;
    assert!(!busy.status.success());
    assert!(String::from_utf8_lossy(&busy.stderr).contains("already active"));
    assert_eq!(f.list().await["active"], *pk);
    check(run(&mut f.host_cmd("disconnect")).await);
    wait_for_exit(ssh, pid).await;

    let (mut ssh, pid) = f.open().await;
    ssh.kill().await.unwrap();
    wait_for_exit(ssh, pid).await;

    let (ssh, pid) = f.open().await;
    let info = f.list().await;
    let ended = f
        .manage(
            &f.owner,
            json!({"action":"disconnect","challenge":info["challenge"],"client":pk}),
        )
        .await;
    assert!(ended["active"].is_null());
    assert_eq!(ended["clients"], granted["clients"]);
    wait_for_exit(ssh, pid).await;

    let (ssh, pid) = f.open().await;
    let info = f.list().await;
    assert_eq!(&info["active"], pk);
    let response = f
        .manage(
            &f.owner,
            json!({"action":"revoke","challenge":info["challenge"],"client":pk}),
        )
        .await;
    assert_eq!(response["clients"], json!([]));
    wait_for_exit(ssh, pid).await;
    let refused = run(&mut f.ssh()).await;
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("access revoked"));
    daemon.kill().await.unwrap();
}

#[tokio::test]
async fn encrypted_websocket_only() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let ws = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend = ws.local_addr().unwrap();
    let proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cert = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    let tls = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.cert.der().clone()],
            rustls::pki_types::PrivatePkcs8KeyDer::from(cert.key_pair.serialize_der()).into(),
        )
        .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(tls));
    let network = format!(
        "relay_url='wss://{}'\nrelay_only=true\nrelay_ca_pem='''{}'''",
        proxy.local_addr().unwrap(),
        cert.cert.pem()
    );
    let proxy_task = tokio::spawn(async move {
        while let Ok((stream, _)) = proxy.accept().await {
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let mut tls = acceptor.accept(stream).await.unwrap();
                let mut relay = tokio::net::TcpStream::connect(backend).await.unwrap();
                let _ = tokio::io::copy_bidirectional(&mut tls, &mut relay).await;
            });
        }
    });
    let task = tokio::spawn(ssh_relay::serve(ws));
    let f = Fixture::new(&network).await;
    // The client should select the common relay when the host declines WebRTC.
    fs::write(
        f.home.join("config.ssh-network.toml"),
        network.replace("relay_only=true", "stun=[]"),
    )
    .unwrap();
    f.enable().await;
    let mut daemon = f.daemon().await;
    f.enroll().await;
    f.roundtrip().await;
    daemon.kill().await.unwrap();
    proxy_task.abort();
    task.abort();
}

struct TestAuth;
impl AuthHandler for TestAuth {
    fn auth_handle(
        &self,
        username: &str,
        realm: &str,
        _: std::net::SocketAddr,
    ) -> Result<Vec<u8>, turn::Error> {
        if username != "test" || realm != "test" {
            return Err(turn::Error::ErrFakeErr);
        }
        Ok(generate_auth_key(username, realm, "disposable"))
    }
}

#[tokio::test]
async fn authenticated_turn_only() {
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let udp = Arc::new(tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap());
    let network = format!(
        "stun=[]\nturn_only=true\n[turn]\nurls=['turn:{}']\nusername='test'\ncredential='disposable'",
        udp.local_addr().unwrap()
    );
    let server = Server::new(ServerConfig {
        conn_configs: vec![ConnConfig {
            conn: udp,
            relay_addr_generator: Box::new(RelayAddressGeneratorStatic {
                relay_address: [127, 0, 0, 1].into(),
                address: "127.0.0.1".to_owned(),
                net: Arc::new(webrtc_util::vnet::net::Net::new(None)),
            }),
        }],
        realm: "test".into(),
        auth_handler: Arc::new(TestAuth),
        channel_bind_timeout: Duration::from_secs(0),
        alloc_close_notify: None,
    })
    .await
    .unwrap();
    let f = Fixture::new(&network).await;
    f.enable().await;
    let mut daemon = f.daemon().await;
    f.enroll().await;
    f.roundtrip().await;
    daemon.kill().await.unwrap();
    server.close().await.unwrap();
}
