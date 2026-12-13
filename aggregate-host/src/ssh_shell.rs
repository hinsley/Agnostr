//! The host creates this handler only after authenticating an approved device on the same stream.
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use russh::{keys::PrivateKey, server, Channel, ChannelId, MethodKind, Pty};
use std::{
    io::{Read, Write},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};

pub(super) fn config(key: PrivateKey) -> Arc<server::Config> {
    Arc::new(server::Config {
        methods: [MethodKind::None].as_slice().into(),
        keys: vec![key],
        max_auth_attempts: 1,
        window_size: 128 * 1024,
        keepalive_interval: Some(Duration::from_secs(30)),
        inactivity_timeout: Some(Duration::from_secs(600)),
        ..Default::default()
    })
}

pub(super) struct Shell {
    connected: Arc<AtomicBool>,
    channel: Option<ChannelId>,
    terminal: Option<(String, PtySize)>,
    running: Option<Running>,
}

impl Shell {
    pub(super) fn new(connected: Arc<AtomicBool>) -> Self {
        Self {
            connected,
            channel: None,
            terminal: None,
            running: None,
        }
    }
}

struct Running {
    input: Option<mpsc::Sender<Vec<u8>>>,
    master: Box<dyn MasterPty + Send>,
    stop: Option<oneshot::Sender<()>>,
    connected: Arc<AtomicBool>,
    reaper: Option<std::thread::JoinHandle<()>>,
    output: tokio::task::JoinHandle<()>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.output.abort();
        self.stop.take();
        // Wait for the child before allowing a new session to claim the terminal.
        if let Some(thread) = self.reaper.take() {
            let _ = thread.join();
        }
        self.connected.store(false, Ordering::Release);
    }
}

fn size(cols: u32, rows: u32, w: u32, h: u32) -> PtySize {
    PtySize {
        rows: if rows == 0 { 24 } else { rows.min(1024) as u16 },
        cols: if cols == 0 { 80 } else { cols.min(1024) as u16 },
        pixel_width: w.min(u16::MAX.into()) as u16,
        pixel_height: h.min(u16::MAX.into()) as u16,
    }
}

fn start(
    connected: Arc<AtomicBool>,
    id: ChannelId,
    session: server::Handle,
    term: String,
    size: PtySize,
) -> anyhow::Result<Running> {
    anyhow::ensure!(crate::ssh::unprivileged(), "refusing a privileged shell");
    let pair = native_pty_system().openpty(size)?;
    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    let shell = std::env::var_os("SHELL")
        .filter(|s| Path::new(s).is_absolute())
        .unwrap_or_else(|| "/bin/sh".into());
    let mut cmd = CommandBuilder::new(&shell);
    cmd.arg("-il");
    cmd.env_clear();
    for var in ["USER", "LOGNAME", "LANG", "LC_ALL"] {
        if let Some(value) = std::env::var_os(var) {
            cmd.env(var, value);
        }
    }
    if let Some(home) = dirs::home_dir() {
        cmd.env("HOME", &home);
        cmd.cwd(home);
    } else {
        cmd.cwd("/");
    }
    cmd.env("SHELL", shell);
    cmd.env(
        "PATH",
        "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    );
    cmd.env("TERM", term);
    let mut child = pair.slave.spawn_command(cmd)?;
    drop(pair.slave);
    let (input, mut rx) = mpsc::channel::<Vec<u8>>(64);
    let (output, mut data) = mpsc::channel(32);
    let (stop, mut cancel) = oneshot::channel();
    let (status, exit) = oneshot::channel();
    std::thread::spawn(move || {
        while let Some(chunk) = rx.blocking_recv() {
            if writer.write_all(&chunk).is_err() {
                break;
            }
        }
    });
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || output.blocking_send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let reaper = std::thread::spawn(move || {
        let code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.exit_code(),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break 255;
                }
                Ok(None) => {}
            }
            if !matches!(cancel.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
                if let Some(pid) = child.process_id() {
                    // portable-pty creates a session led by this child. Signal
                    // its own process group, never a caller-supplied PID.
                    unsafe {
                        libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
                    }
                }
                let _ = child.kill();
                let _ = child.wait();
                break 255;
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        let _ = status.send(code);
    });
    let output = tokio::spawn(async move {
        tokio::pin!(exit);
        let mut code = None;
        let mut drain_deadline = None;
        loop {
            tokio::select! {
                result = &mut exit, if code.is_none() => {
                    code = Some(result.unwrap_or(255));
                    drain_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(2));
                },
                chunk = data.recv() => {
                    let Some(chunk) = chunk else { break; };
                    if session.data(id, chunk).await.is_err() { return; }
                }
                _ = async {
                    match drain_deadline {
                        Some(deadline) => tokio::time::sleep_until(deadline).await,
                        None => std::future::pending::<()>().await,
                    }
                } => break,
            }
        }
        let code = match code {
            Some(code) => code,
            None => tokio::time::timeout(Duration::from_secs(2), &mut exit)
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or(255),
        };
        let _ = session.exit_status_request(id, code).await;
        let _ = session.eof(id).await;
        let _ = session.close(id).await;
    });
    connected.store(true, Ordering::Release);
    Ok(Running {
        input: Some(input),
        master: pair.master,
        stop: Some(stop),
        reaper: Some(reaper),
        connected,
        output,
    })
}

impl server::Handler for Shell {
    type Error = russh::Error;

    async fn auth_none(&mut self, user: &str) -> Result<server::Auth, Self::Error> {
        // The fixed username never selects an OS account.
        Ok(if user == "aggregate" && crate::ssh::unprivileged() {
            server::Auth::Accept
        } else {
            server::Auth::Reject {
                proceed_with_methods: None,
                partial_success: false,
            }
        })
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if self.channel.is_none() {
            self.channel = Some(channel.id());
            reply.accept().await;
        }
        Ok(())
    }

    async fn pty_request(
        &mut self,
        id: ChannelId,
        term: &str,
        cols: u32,
        rows: u32,
        width: u32,
        height: u32,
        _: &[(Pty, u32)],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if self.channel == Some(id)
            && self.running.is_none()
            && !term.is_empty()
            && term.len() <= 64
            && term
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        {
            self.terminal = Some((term.into(), size(cols, rows, width, height)));
            session.channel_success(id)
        } else {
            session.channel_failure(id)
        }
    }

    async fn shell_request(
        &mut self,
        id: ChannelId,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if self.channel != Some(id) || self.running.is_some() {
            return session.channel_failure(id);
        }
        let Some((term, size)) = self.terminal.take() else {
            return session.channel_failure(id);
        };
        match start(self.connected.clone(), id, session.handle(), term, size) {
            Ok(running) => {
                self.running = Some(running);
                session.channel_success(id)
            }
            Err(e) => {
                tracing::warn!("SSH shell not started: {e}");
                session.channel_failure(id)
            }
        }
    }

    async fn data(
        &mut self,
        id: ChannelId,
        data: &[u8],
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if self.channel == Some(id) {
            if let Some(input) = self.running.as_ref().and_then(|run| run.input.as_ref()) {
                input
                    .try_send(data.to_vec())
                    .map_err(|_| russh::Error::Disconnect)?;
            }
        }
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        id: ChannelId,
        cols: u32,
        rows: u32,
        width: u32,
        height: u32,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if self.channel == Some(id)
            && self
                .running
                .as_ref()
                .is_some_and(|r| r.master.resize(size(cols, rows, width, height)).is_ok())
        {
            session.channel_success(id)
        } else {
            session.channel_failure(id)
        }
    }

    async fn channel_eof(
        &mut self,
        id: ChannelId,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if self.channel == Some(id) {
            if let Some(run) = &mut self.running {
                run.input.take();
            }
        }
        Ok(())
    }

    async fn channel_close(
        &mut self,
        id: ChannelId,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if self.channel == Some(id) {
            self.running.take();
            session.disconnect(russh::Disconnect::ByApplication, "Terminal closed", "")?;
        }
        Ok(())
    }

    async fn exec_request(
        &mut self,
        id: ChannelId,
        _: &[u8],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_failure(id)
    }
    async fn subsystem_request(
        &mut self,
        id: ChannelId,
        _: &str,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_failure(id)
    }
}
