//! Relay role: accepts authenticated host connections over QUIC and opens one stream per client
//! on request from the relay process, which speaks over a local unix socket.
//!
//! A request is `open <host name>\n`. The answer is `ok\n` or `no\n`; after `ok` every byte is
//! the client's stream, both ways.

use std::{
    collections::HashMap,
    future::Future,
    io,
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use quinn::{Connection, Endpoint, VarInt};
use tokio::{
    io::AsyncWriteExt,
    net::{UnixListener, UnixStream},
    sync::{OwnedSemaphorePermit, Semaphore},
    task::JoinHandle,
    time::{sleep, timeout},
};

use crate::{
    config::{HOST_MAX_STREAMS, HostEntry, RELAY_MAX_STREAMS, RelayConfig},
    events::{Event, EventSink},
    pipe::pipe,
    proto::{self, HANDSHAKE_TIMEOUT, LINE_LIMIT, close},
    tls,
};

/// How long the relay waits for stream credit before it tells the caller to use another path.
const OPEN_TIMEOUT: Duration = Duration::from_secs(2);
const LIVENESS_SAMPLE: Duration = Duration::from_millis(100);
/// Hosts mid-handshake at once. A host dials rarely, so this only matters under a flood.
const MAX_HANDSHAKES: usize = 32;
/// Unauthenticated rejections logged per window; the rest are counted into one summary event.
const REJECT_BURST: u32 = 5;
const REJECT_WINDOW: Duration = Duration::from_secs(10);
/// Wait before the next `accept` after an error such as a full file table.
const ACCEPT_RETRY: Duration = Duration::from_millis(100);

/// What to do with a connection attempt before any handshake state exists for it.
#[derive(Debug, PartialEq, Eq)]
enum Admission {
    Accept,
    /// Ask the sender to prove it receives packets at its claimed address first.
    Retry,
    Refuse,
}

/// An attempt from an unvalidated address costs the relay one stateless Retry packet and nothing
/// else, so a spoofed flood cannot fill the handshake slots or amplify traffic at its victim.
fn admission(address_validated: bool, handshake_slot_free: bool) -> Admission {
    match (address_validated, handshake_slot_free) {
        (false, _) => Admission::Retry,
        (true, true) => Admission::Accept,
        (true, false) => Admission::Refuse,
    }
}

/// Limits how often rejections reach the event log, so a flood of bad attempts cannot flood it.
struct RejectLog {
    events: EventSink,
    window: Mutex<RejectWindow>,
}

struct RejectWindow {
    started: Instant,
    reported: u32,
    suppressed: u64,
}

impl RejectLog {
    fn new(events: EventSink) -> Self {
        Self {
            events,
            window: Mutex::new(RejectWindow {
                started: Instant::now(),
                reported: 0,
                suppressed: 0,
            }),
        }
    }

    fn reject(&self, from: String, reason: String) {
        self.reject_at(Instant::now(), from, reason);
    }

    fn reject_at(&self, now: Instant, from: String, reason: String) {
        let mut window = self.window.lock().unwrap();
        if now.duration_since(window.started) >= REJECT_WINDOW {
            if window.suppressed > 0 {
                (self.events)(Event::AuthRejectsSuppressed {
                    count: window.suppressed,
                });
            }
            *window = RejectWindow {
                started: now,
                reported: 0,
                suppressed: 0,
            };
        }
        if window.reported < REJECT_BURST {
            window.reported += 1;
            (self.events)(Event::AuthReject { from, reason });
        } else {
            window.suppressed += 1;
        }
    }
}

/// Stops its task when dropped, so no exit path of the owner leaves it running.
struct AbortOnDrop(JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct Host {
    name: String,
    secret_sha256: [u8; 32],
}

struct Live {
    connection: Connection,
    generation: u64,
    /// One permit per stream the host lets the relay open, held while a client uses it.
    permits: Arc<Semaphore>,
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
                permits: Arc::new(Semaphore::new(HOST_MAX_STREAMS as usize)),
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
    fn connection(&self, name: &str) -> Option<(Connection, Arc<Semaphore>)> {
        let live = self.live.lock().unwrap();
        let entry = live.get(name)?;
        let quiet = entry.heard.lock().unwrap().elapsed();
        (quiet <= self.stale_after).then(|| (entry.connection.clone(), entry.permits.clone()))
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
    retries: Arc<AtomicU64>,
}

impl RelayHandle {
    /// Connection attempts answered with a Retry because their address was not yet validated.
    pub fn retries(&self) -> u64 {
        self.retries.load(Ordering::Relaxed)
    }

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

    let retries = Arc::new(AtomicU64::new(0));
    let rejects = Arc::new(RejectLog::new(events.clone()));
    let handshakes = Arc::new(Semaphore::new(MAX_HANDSHAKES));
    let accept_hosts = tokio::spawn({
        let endpoint = endpoint.clone();
        let registry = registry.clone();
        let events = events.clone();
        let retries = retries.clone();
        async move {
            while let Some(incoming) = endpoint.accept().await {
                let permit = handshakes.clone().try_acquire_owned().ok();
                match admission(incoming.remote_address_validated(), permit.is_some()) {
                    Admission::Retry => {
                        retries.fetch_add(1, Ordering::Relaxed);
                        let _ = incoming.retry();
                        continue;
                    }
                    Admission::Refuse => {
                        incoming.refuse();
                        continue;
                    }
                    Admission::Accept => {}
                }
                let registry = registry.clone();
                let events = events.clone();
                let rejects = rejects.clone();
                tokio::spawn(async move {
                    let from = incoming.remote_address().to_string();
                    match incoming.await {
                        Ok(connection) => {
                            serve_host(connection, from, registry, events, rejects, permit).await;
                        }
                        Err(error) => rejects.reject(from, format!("handshake: {error}")),
                    }
                });
            }
        }
    });
    let accept_requests = tokio::spawn({
        let registry = registry.clone();
        let events = events.clone();
        async move {
            accept_forever(
                || listener.accept(),
                |(socket, _)| {
                    tokio::spawn(serve_request(socket, registry.clone(), events.clone()));
                },
            )
            .await;
        }
    });
    events(Event::Listening {
        addr: udp_addr.to_string(),
    });
    Ok(RelayHandle {
        udp_addr,
        endpoint,
        tasks: vec![accept_hosts, accept_requests],
        retries,
    })
}

/// Authenticates a freshly connected host on its first stream, then keeps it registered until
/// the connection ends.
async fn serve_host(
    connection: Connection,
    from: String,
    registry: Arc<Registry>,
    events: EventSink,
    rejects: Arc<RejectLog>,
    handshake_slot: Option<OwnedSemaphorePermit>,
) {
    let reject = |reason: &str, code: u32| {
        rejects.reject(from.clone(), reason.to_string());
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
    // The host is authenticated; it no longer counts against the handshake limit.
    drop(handshake_slot);
    let heard = Arc::new(Mutex::new(Instant::now()));
    let (generation, previous) = registry.attach(&name, connection.clone(), heard.clone());
    let _watcher = AbortOnDrop(tokio::spawn(watch_liveness(connection.clone(), heard)));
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
    if registry.detach(&name, generation) {
        events(Event::HostDown {
            host: name,
            reason: reason.to_string(),
        });
    }
}

/// QUIC reports no "last heard" time, so this samples the datagram counter. Either side pings every
/// keep-alive interval, so a live path moves the counter at least that often. It ends with the
/// connection.
async fn watch_liveness(connection: Connection, heard: Arc<Mutex<Instant>>) {
    watch_counter(
        || {
            connection
                .close_reason()
                .is_none()
                .then(|| connection.stats().udp_rx.datagrams)
        },
        heard,
    )
    .await;
}

/// Records when `read` last returned a new value. `None` from `read` ends the watch.
async fn watch_counter(read: impl Fn() -> Option<u64>, heard: Arc<Mutex<Instant>>) {
    let Some(mut seen) = read() else { return };
    loop {
        sleep(LIVENESS_SAMPLE).await;
        let Some(now) = read() else { return };
        if now != seen {
            seen = now;
            *heard.lock().unwrap() = Instant::now();
        }
    }
}

/// Runs `handle` for each connection `accept` yields. An error from `accept` (a full file
/// table, an aborted connection) is not the end of the listener: it waits and tries again.
async fn accept_forever<T, Fut>(mut accept: impl FnMut() -> Fut, mut handle: impl FnMut(T))
where
    Fut: Future<Output = io::Result<T>>,
{
    loop {
        match accept().await {
            Ok(accepted) => handle(accepted),
            Err(_) => sleep(ACCEPT_RETRY).await,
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
    // Past the host's stream limit, opening would wait for credit that is not coming. Answering
    // `no` at once sends the client down the TCP path without the wait.
    let opened = match registry.connection(name) {
        Some((connection, permits)) => match permits.try_acquire_owned() {
            Ok(permit) => timeout(OPEN_TIMEOUT, connection.open_bi())
                .await
                .ok()
                .and_then(Result::ok)
                .map(|streams| (streams, permit)),
            Err(_) => None,
        },
        None => None,
    };
    let Some(((send, recv), _permit)) = opened else {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unvalidated_address_gets_a_retry_before_anything_else() {
        assert_eq!(admission(false, true), Admission::Retry);
        assert_eq!(admission(false, false), Admission::Retry);
        assert_eq!(admission(true, true), Admission::Accept);
        assert_eq!(admission(true, false), Admission::Refuse);
    }

    #[test]
    fn rejections_are_logged_up_to_a_burst_then_summarized() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink: EventSink = {
            let seen = seen.clone();
            Arc::new(move |event| seen.lock().unwrap().push(event))
        };
        let log = RejectLog::new(sink);
        let start = Instant::now();
        for _ in 0..20 {
            log.reject_at(start, "1.2.3.4:5".into(), "bad-auth-line".into());
        }
        assert_eq!(seen.lock().unwrap().len(), REJECT_BURST as usize);

        log.reject_at(
            start + REJECT_WINDOW,
            "1.2.3.4:5".into(),
            "bad-auth-line".into(),
        );
        let seen = seen.lock().unwrap();
        assert_eq!(
            seen[REJECT_BURST as usize],
            Event::AuthRejectsSuppressed {
                count: u64::from(20 - REJECT_BURST)
            }
        );
        assert!(matches!(seen.last(), Some(Event::AuthReject { .. })));
    }

    #[tokio::test]
    async fn the_liveness_watch_ends_with_its_connection() {
        let heard = Arc::new(Mutex::new(Instant::now()));
        let calls = Arc::new(AtomicU64::new(0));
        let read = {
            let calls = calls.clone();
            // The counter moves once, then the connection is gone.
            move || match calls.fetch_add(1, Ordering::Relaxed) {
                0 => Some(7),
                1 => Some(8),
                _ => None,
            }
        };
        let before = *heard.lock().unwrap();
        timeout(Duration::from_secs(2), watch_counter(read, heard.clone()))
            .await
            .expect("the watch kept running after the connection closed");
        assert!(*heard.lock().unwrap() > before);
    }

    #[tokio::test]
    async fn an_error_from_accept_does_not_end_the_listener() {
        let attempts = Arc::new(AtomicU64::new(0));
        let handled = Arc::new(Mutex::new(Vec::new()));
        let accept = {
            let attempts = attempts.clone();
            move || {
                let attempt = attempts.fetch_add(1, Ordering::Relaxed);
                async move {
                    match attempt {
                        0 | 1 => Err(io::Error::other("too many open files")),
                        2 | 3 => Ok(attempt),
                        _ => std::future::pending().await,
                    }
                }
            }
        };
        let listener = tokio::spawn({
            let handled = handled.clone();
            async move {
                accept_forever(accept, |value| handled.lock().unwrap().push(value)).await;
            }
        });
        timeout(Duration::from_secs(2), async {
            while handled.lock().unwrap().len() < 2 {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the listener stopped after an error");
        assert_eq!(*handled.lock().unwrap(), vec![2, 3]);
        listener.abort();
    }
}
