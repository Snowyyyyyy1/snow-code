//! Relay role: accepts authenticated host connections over QUIC and opens one stream per client
//! on request from the relay process, which speaks over a local unix socket.
//!
//! A request is `open <host name>\n`. The answer is `ok\n` or `no\n`; after `ok` every byte is
//! the client's stream, both ways.

use std::{
    collections::HashMap,
    io,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use quinn::{Connection, Endpoint, VarInt};
use tokio::{
    io::AsyncWriteExt,
    net::{UnixListener, UnixStream},
    task::JoinHandle,
    time::timeout,
};

use crate::{
    config::{HostEntry, RELAY_MAX_STREAMS, RelayConfig},
    events::{Event, EventSink},
    pipe::pipe,
    proto::{self, HANDSHAKE_TIMEOUT, LINE_LIMIT, close},
    tls,
};

/// How long the relay waits for stream credit before it tells the caller to use another path.
const OPEN_TIMEOUT: Duration = Duration::from_secs(2);
const LIVENESS_SAMPLE: Duration = Duration::from_millis(100);

struct Host {
    name: String,
    secret_sha256: [u8; 32],
}

struct Live {
    connection: Connection,
    generation: u64,
    /// When a datagram last arrived on this connection, as seen by `watch_liveness`.
    heard: Arc<Mutex<Instant>>,
}

struct Registry {
    /// A connection silent for this long is treated as down for new streams, well before the idle
    /// timeout closes it.
    stale_after: Duration,
    hosts: Vec<Host>,
    live: Mutex<HashMap<String, Live>>,
    next_generation: Mutex<u64>,
}

impl Registry {
    /// Checks every entry, so the time taken does not depend on which one matched.
    fn authenticate(&self, secret: &str) -> Option<&str> {
        let digest = proto::sha256(secret);
        let mut matched = None;
        for host in &self.hosts {
            if proto::digests_equal(&host.secret_sha256, &digest) {
                matched = Some(host.name.as_str());
            }
        }
        matched
    }

    /// Stores the connection and returns the one it replaced, if any.
    fn attach(
        &self,
        name: &str,
        connection: Connection,
        heard: Arc<Mutex<Instant>>,
    ) -> (u64, Option<Connection>) {
        let generation = {
            let mut next = self.next_generation.lock().unwrap();
            *next += 1;
            *next
        };
        let previous = self.live.lock().unwrap().insert(
            name.to_string(),
            Live {
                connection,
                generation,
                heard,
            },
        );
        (generation, previous.map(|live| live.connection))
    }

    /// Removes the entry only when it is still the one this generation stored.
    fn detach(&self, name: &str, generation: u64) -> bool {
        let mut live = self.live.lock().unwrap();
        if live
            .get(name)
            .is_some_and(|entry| entry.generation == generation)
        {
            live.remove(name);
            return true;
        }
        false
    }

    /// The connection to open a stream on, or `None` when the host is absent or has gone quiet.
    fn connection(&self, name: &str) -> Option<Connection> {
        let live = self.live.lock().unwrap();
        let entry = live.get(name)?;
        let quiet = entry.heard.lock().unwrap().elapsed();
        (quiet <= self.stale_after).then(|| entry.connection.clone())
    }
}

fn parse_hosts(entries: &[HostEntry]) -> io::Result<Vec<Host>> {
    entries
        .iter()
        .map(|entry| {
            let bytes = hex_decode(&entry.secret_sha256).ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "secretSha256 is not 64 hex digits",
                )
            })?;
            Ok(Host {
                name: entry.name.clone(),
                secret_sha256: bytes,
            })
        })
        .collect()
}

fn hex_decode(text: &str) -> Option<[u8; 32]> {
    if text.len() != 64 {
        return None;
    }
    let mut bytes = [0u8; 32];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(text.get(index * 2..index * 2 + 2)?, 16).ok()?;
    }
    Some(bytes)
}

pub struct RelayHandle {
    pub udp_addr: SocketAddr,
    endpoint: Endpoint,
    tasks: Vec<JoinHandle<()>>,
}

impl RelayHandle {
    pub async fn close(self) {
        self.endpoint
            .close(VarInt::from_u32(close::SHUTDOWN), b"shutdown");
        for task in &self.tasks {
            task.abort();
        }
        let _ = timeout(Duration::from_millis(300), self.endpoint.wait_idle()).await;
    }
}

pub async fn run_relay(
    config: RelayConfig,
    events: EventSink,
) -> Result<RelayHandle, Box<dyn std::error::Error + Send + Sync>> {
    let registry = Arc::new(Registry {
        stale_after: config.tuning.stale_after(),
        hosts: parse_hosts(&config.hosts)?,
        live: Mutex::new(HashMap::new()),
        next_generation: Mutex::new(0),
    });
    let server = tls::server_config(
        &config.cert_pem,
        &config.key_pem,
        &config.tuning,
        RELAY_MAX_STREAMS,
    )?;
    let endpoint = Endpoint::server(server, config.listen)?;
    let udp_addr = endpoint.local_addr()?;

    let _ = std::fs::remove_file(&config.socket);
    let listener = UnixListener::bind(&config.socket)?;

    let accept_hosts = tokio::spawn({
        let endpoint = endpoint.clone();
        let registry = registry.clone();
        let events = events.clone();
        async move {
            while let Some(incoming) = endpoint.accept().await {
                let registry = registry.clone();
                let events = events.clone();
                tokio::spawn(async move {
                    let from = incoming.remote_address().to_string();
                    match incoming.await {
                        Ok(connection) => serve_host(connection, from, registry, events).await,
                        Err(error) => events(Event::AuthReject {
                            from,
                            reason: format!("handshake: {error}"),
                        }),
                    }
                });
            }
        }
    });
    let accept_requests = tokio::spawn({
        let registry = registry.clone();
        let events = events.clone();
        async move {
            while let Ok((socket, _)) = listener.accept().await {
                tokio::spawn(serve_request(socket, registry.clone(), events.clone()));
            }
        }
    });
    events(Event::Listening {
        addr: udp_addr.to_string(),
    });
    Ok(RelayHandle {
        udp_addr,
        endpoint,
        tasks: vec![accept_hosts, accept_requests],
    })
}

/// Authenticates a freshly connected host on its first stream, then keeps it registered until
/// the connection ends.
async fn serve_host(
    connection: Connection,
    from: String,
    registry: Arc<Registry>,
    events: EventSink,
) {
    let reject = |reason: &str, code: u32| {
        events(Event::AuthReject {
            from: from.clone(),
            reason: reason.to_string(),
        });
        connection.close(VarInt::from_u32(code), reason.as_bytes());
    };
    let Ok(Ok((mut send, mut recv))) = timeout(HANDSHAKE_TIMEOUT, connection.accept_bi()).await
    else {
        return reject("no-auth-stream", close::BAD_REQUEST);
    };
    let Ok(Ok(line)) = timeout(HANDSHAKE_TIMEOUT, proto::read_line(&mut recv, LINE_LIMIT)).await
    else {
        return reject("bad-auth-line", close::BAD_REQUEST);
    };
    let Some(secret) = proto::parse_auth_line(&line) else {
        return reject("bad-auth-line", close::BAD_REQUEST);
    };
    let Some(name) = registry.authenticate(secret).map(str::to_string) else {
        let _ = send.write_all(b"error unauthorized\n").await;
        let _ = send.finish();
        // The close frame can overtake the stream data; the host also learns it from the code.
        tokio::time::sleep(Duration::from_millis(50)).await;
        return reject("unauthorized", close::UNAUTHORIZED);
    };
    let heard = Arc::new(Mutex::new(Instant::now()));
    let (generation, previous) = registry.attach(&name, connection.clone(), heard.clone());
    let watcher = tokio::spawn(watch_liveness(connection.clone(), heard));
    if let Some(previous) = previous {
        previous.close(VarInt::from_u32(close::REPLACED), b"replaced");
    }
    if send.write_all(b"ok\n").await.is_err() || send.finish().is_err() {
        registry.detach(&name, generation);
        return;
    }
    events(Event::HostUp {
        host: name.clone(),
        from,
    });
    let reason = connection.closed().await;
    watcher.abort();
    if registry.detach(&name, generation) {
        events(Event::HostDown {
            host: name,
            reason: reason.to_string(),
        });
    }
}

/// QUIC reports no "last heard" time, so this samples the datagram counter. Either side pings every
/// keep-alive interval, so a live path moves the counter at least that often.
async fn watch_liveness(connection: Connection, heard: Arc<Mutex<Instant>>) {
    let mut seen = connection.stats().udp_rx.datagrams;
    loop {
        tokio::time::sleep(LIVENESS_SAMPLE).await;
        let now = connection.stats().udp_rx.datagrams;
        if now != seen {
            seen = now;
            *heard.lock().unwrap() = Instant::now();
        }
    }
}

/// Serves one request from the relay process: open a stream toward the named host and pipe it.
async fn serve_request(mut socket: UnixStream, registry: Arc<Registry>, events: EventSink) {
    let Ok(Ok(line)) = timeout(Duration::from_secs(2), proto::read_line(&mut socket, 256)).await
    else {
        return;
    };
    let Some(name) = line.strip_prefix("open ") else {
        let _ = socket.write_all(b"no\n").await;
        return;
    };
    let opened = match registry.connection(name) {
        Some(connection) => timeout(OPEN_TIMEOUT, connection.open_bi())
            .await
            .ok()
            .and_then(Result::ok),
        None => None,
    };
    let Some((send, recv)) = opened else {
        let _ = socket.write_all(b"no\n").await;
        return;
    };
    if socket.write_all(b"ok\n").await.is_err() {
        return;
    }
    let started = Instant::now();
    let moved = pipe(&mut socket, send, recv).await;
    events(Event::Stream {
        host: name.to_string(),
        up: moved.to_stream,
        down: moved.from_stream,
        ms: started.elapsed().as_millis() as u64,
    });
}
