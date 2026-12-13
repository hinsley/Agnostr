use super::{secret_text, CHUNK, CONNECT};
use crate::{
    cloud::is_hex,
    crypto::{SessionCipher, DIR_HOST_TO_OWNER, DIR_OWNER_TO_HOST},
};
use anyhow::{ensure, Context, Result};
use futures_util::{SinkExt, StreamExt};
use rustls::{
    pki_types::{pem::PemObject, CertificateDer},
    ClientConfig, RootCertStore,
};
use serde::Deserialize;
use std::{path::Path, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};
use tokio_tungstenite::{
    connect_async_tls_with_config,
    tungstenite::{http::Uri, protocol::WebSocketConfig, Message},
    Connector, MaybeTlsStream, WebSocketStream,
};
use webrtc::{
    api::APIBuilder,
    ice_transport::ice_server::RTCIceServer,
    peer_connection::{
        configuration::RTCConfiguration, policy::ice_transport_policy::RTCIceTransportPolicy,
        RTCPeerConnection,
    },
};

#[derive(Default, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Network {
    stun: Option<Vec<String>>,
    turn: Option<RTCIceServer>,
    #[serde(default)]
    pub turn_only: bool,
    pub relay_url: Option<String>,
    relay_ca_pem: Option<String>,
    #[serde(default)]
    pub relay_only: bool,
}

impl Network {
    pub fn load(cfg: &Path, default: Vec<String>) -> Result<Self> {
        let path = cfg.with_extension("ssh-network.toml");
        let mut net: Self = if path.try_exists()? {
            toml::from_str(&secret_text(&path, 16 * 1024)?)
                .map_err(|_| anyhow::anyhow!("invalid SSH network settings"))?
        } else {
            Self::default()
        };
        let stun = net.stun.get_or_insert(default);
        ensure!(
            stun.iter().all(|s| s.starts_with("stun:")),
            "configure TURN with credentials in the SSH network file"
        );
        if let Some(turn) = &net.turn {
            ensure!(
                !turn.username.is_empty()
                    && !turn.credential.is_empty()
                    && !turn.urls.is_empty()
                    && turn
                        .urls
                        .iter()
                        .all(|s| s.starts_with("turn:") && !s.contains("transport=tcp")),
                "TURN needs UDP URLs and credentials"
            );
        }
        if let Some(url) = &net.relay_url {
            let uri: Uri = url.parse().context("invalid SSH relay URL")?;
            ensure!(
                uri.host().is_some()
                    && !uri.authority().unwrap().as_str().contains('@')
                    && uri.scheme_str() == Some("wss"),
                "use wss:// for SSH relay connections"
            );
        }
        ensure!(
            !net.turn_only || net.turn.is_some() && !net.relay_only,
            "invalid TURN-only configuration"
        );
        ensure!(
            !net.relay_only || net.relay_url.is_some(),
            "missing SSH relay URL"
        );
        Ok(net)
    }

    pub fn relay_id(&self) -> Option<String> {
        if self.turn_only {
            None
        } else {
            self.relay_url
                .as_deref()
                .map(|url| crate::sha256_hex_lowercase(url.as_bytes()))
        }
    }

    pub async fn peer(&self) -> Result<RTCPeerConnection> {
        let mut ice_servers = vec![];
        if let Some(urls) = &self.stun {
            if !urls.is_empty() && !self.turn_only {
                ice_servers.push(RTCIceServer {
                    urls: urls.clone(),
                    ..Default::default()
                });
            }
        }
        ice_servers.extend(self.turn.clone());
        Ok(APIBuilder::new()
            .build()
            .new_peer_connection(RTCConfiguration {
                ice_servers,
                ice_transport_policy: if self.turn_only {
                    RTCIceTransportPolicy::Relay
                } else {
                    RTCIceTransportPolicy::All
                },
                ..Default::default()
            })
            .await?)
    }
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
pub(super) struct Relay {
    ws: Socket,
    cipher: SessionCipher,
    outgoing: u8,
    incoming: u8,
}

async fn next_packet(ws: &mut Socket) -> Result<Vec<u8>> {
    loop {
        match ws.next().await.context("SSH relay closed")?? {
            Message::Binary(data) => return Ok(data),
            Message::Ping(_) | Message::Pong(_) => continue,
            _ => anyhow::bail!("SSH relay closed or sent invalid data"),
        }
    }
}

impl Relay {
    pub async fn connect(
        network: &Network,
        key: &[u8; 32],
        client: &str,
        host: &str,
        sid: &str,
        nonce: &str,
        is_host: bool,
    ) -> Result<Self> {
        ensure!(
            is_hex(sid, 32) && is_hex(nonce, 64),
            "invalid relay session"
        );
        let context = format!("aggregate-ssh-relay-v1:{client}:{host}:{sid}:{nonce}");
        let room = crate::sha256_hex_lowercase(context.as_bytes());
        let cipher = SessionCipher::derive(key, &context, sid, nonce)?;
        let config = WebSocketConfig {
            max_message_size: Some(CHUNK + 32),
            max_frame_size: Some(CHUNK + 32),
            ..Default::default()
        };
        let url = network.relay_url.as_deref().context("missing relay URL")?;
        let connector = if let Some(pem) = &network.relay_ca_pem {
            let mut roots = RootCertStore::empty();
            roots.add(CertificateDer::from_pem_slice(pem.as_bytes())?)?;
            let tls = ClientConfig::builder()
                .with_root_certificates(roots)
                .with_no_client_auth();
            Some(Connector::Rustls(std::sync::Arc::new(tls)))
        } else {
            None
        };
        let (mut ws, _) = connect_async_tls_with_config(url, Some(config), true, connector).await?;
        ws.send(Message::Text(room)).await?;
        let (outgoing, incoming) = if is_host {
            (DIR_HOST_TO_OWNER, DIR_OWNER_TO_HOST)
        } else {
            (DIR_OWNER_TO_HOST, DIR_HOST_TO_OWNER)
        };
        // The relay knows the room number. Each endpoint proves possession of the
        // session key before the host passes any bytes to the SSH server.
        ws.send(Message::Binary(
            cipher.encrypt_packet(outgoing, 0, b"ready")?,
        ))
        .await?;
        let (seq, proof) = cipher.decrypt_packet(incoming, &next_packet(&mut ws).await?)?;
        ensure!(
            seq == 0 && proof == b"ready",
            "SSH relay authentication failed"
        );
        Ok(Self {
            ws,
            cipher,
            outgoing,
            incoming,
        })
    }

    pub async fn pump<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
        self,
        mut read: R,
        mut write: W,
    ) -> Result<()> {
        let Self {
            ws,
            cipher,
            outgoing,
            incoming,
        } = self;
        let (mut sink, mut stream) = ws.split();
        let send = async {
            let mut buf = [0; CHUNK];
            for seq in 1..=u64::MAX {
                let n = read.read(&mut buf).await?;
                let packet = cipher.encrypt_packet(outgoing, seq, &buf[..n])?;
                timeout(CONNECT, sink.send(Message::Binary(packet))).await??;
                if n == 0 {
                    return Ok::<_, anyhow::Error>(());
                }
            }
            anyhow::bail!("relay sequence exhausted")
        };
        let recv = async {
            let mut expected = 1;
            while let Some(message) = timeout(Duration::from_secs(150), stream.next()).await? {
                match message? {
                    Message::Binary(data) => {
                        let (seq, plain) = cipher.decrypt_packet(incoming, &data)?;
                        ensure!(
                            seq == expected && plain.len() <= CHUNK,
                            "invalid SSH relay sequence"
                        );
                        expected = seq.checked_add(1).context("relay sequence exhausted")?;
                        if plain.is_empty() {
                            write.shutdown().await?;
                            return Ok::<_, anyhow::Error>(());
                        }
                        write.write_all(&plain).await?;
                        write.flush().await?;
                    }
                    Message::Ping(_) | Message::Pong(_) => continue,
                    _ => break,
                }
            }
            anyhow::bail!("SSH relay disconnected")
        };
        tokio::select! {
            res = send => res,
            res = recv => res,
        }
    }
}
