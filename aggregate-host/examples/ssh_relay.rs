//! Run behind a TLS WebSocket proxy. Each room connects two outbound sockets.
use anyhow::{ensure, Context, Result};
use futures_util::{SinkExt, StreamExt};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{oneshot, Mutex, Semaphore},
    time::timeout,
};
use tokio_tungstenite::{
    accept_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
    WebSocketStream,
};

type Socket = WebSocketStream<TcpStream>;
type Rooms = Arc<Mutex<HashMap<String, oneshot::Sender<Socket>>>>;

async fn join(stream: TcpStream, rooms: Rooms) -> Result<()> {
    let (room, ws) = timeout(Duration::from_secs(5), async {
        let config = WebSocketConfig {
            max_frame_size: Some(8224),
            max_message_size: Some(8224),
            ..Default::default()
        };
        let mut ws = accept_async_with_config(stream, Some(config)).await?;
        let Message::Text(room) = ws.next().await.context("no room")?? else {
            anyhow::bail!("invalid room")
        };
        ensure!(
            room.len() == 64 && room.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid room"
        );
        Ok::<_, anyhow::Error>((room, ws))
    })
    .await??;
    let (tx, rx) = oneshot::channel();
    {
        let mut waiting = rooms.lock().await;
        if let Some(other) = waiting.remove(&room) {
            let _ = other.send(ws);
            return Ok(());
        }
        waiting.insert(room.clone(), tx);
    }
    let other = match timeout(Duration::from_secs(25), rx).await {
        Ok(Ok(other)) => other,
        _ => {
            let mut waiting = rooms.lock().await;
            if waiting.get(&room).is_some_and(|tx| tx.is_closed()) {
                waiting.remove(&room);
            }
            return Ok(());
        }
    };
    let (mut a_tx, mut a_rx) = ws.split();
    let (mut b_tx, mut b_rx) = other.split();
    let copy = async {
        loop {
            let (msg, sink) = timeout(Duration::from_secs(150), async {
                tokio::select! {
                    m = a_rx.next() => (m, &mut b_tx),
                    m = b_rx.next() => (m, &mut a_tx),
                }
            })
            .await?;
            match msg {
                Some(Ok(msg @ Message::Binary(_))) => {
                    timeout(Duration::from_secs(20), sink.send(msg)).await??
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                _ => return Ok::<(), anyhow::Error>(()),
            }
        }
    };
    timeout(Duration::from_secs(8 * 3600), copy).await?
}

pub async fn serve(listener: TcpListener) -> Result<()> {
    let rooms = Rooms::default();
    let slots = Arc::new(Semaphore::new(128));
    loop {
        let (stream, _) = listener.accept().await?;
        let Ok(permit) = slots.clone().try_acquire_owned() else {
            continue;
        };
        let rooms = rooms.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let _ = join(stream, rooms).await;
        });
    }
}

#[cfg(not(test))]
#[tokio::main]
async fn main() -> Result<()> {
    let port = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "8788".into())
        .parse::<u16>()?;
    serve(TcpListener::bind(("127.0.0.1", port)).await?).await
}
