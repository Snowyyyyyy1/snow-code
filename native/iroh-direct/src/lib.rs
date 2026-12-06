//! Thin wrapper around iroh that carries Snow Code's own HTTP and WebSocket bytes over QUIC.
//!
//! A host bridges every QUIC bidirectional stream to one connection on the server's private
//! socket, so the server sees an ordinary HTTP client and applies its normal bearer auth. A
//! client listens on loopback and maps every accepted TCP connection to one stream on a single
//! QUIC connection to the pinned host, which iroh upgrades from relayed to direct when a hole
//! punch succeeds. Nothing here dials n0's relays or address lookup services: every relay comes
//! from the caller, and peers are dialed by the node id and relay that pairing pinned.

use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayConfig, RelayMap, RelayMode, RelayUrl, SecretKey,
    TransportAddr, Watcher,
    dns::{BoxIter, DnsError, DnsResolver, Resolver, TxtRecordData},
    endpoint::{Connection, QuicTransportConfig, RecvStream, SendStream, presets},
};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Mutex, Notify, mpsc},
};

#[cfg(feature = "ffi")]
pub mod ffi;

pub type Error = Box<dyn std::error::Error + Send + Sync>;
pub type Result<T> = std::result::Result<T, Error>;

/// The only protocol a host accepts: raw HTTP/1.1 bytes, one exchange per bidirectional stream.
pub const ALPN: &[u8] = b"snw/http/1";

/// How long a client waits for the QUIC handshake before it reports the host unreachable.
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);
const KEEP_ALIVE: Duration = Duration::from_secs(5);
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const DNS_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RelaySpec {
    pub url: String,
    /// The relay's `access.shared_token`, sent as `Authorization: Bearer`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    /// The relay's real addresses, which answer every lookup of its name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub addresses: Vec<IpAddr>,
}

#[derive(Debug, Clone, Default)]
pub struct NetworkOptions {
    pub relays: Vec<RelaySpec>,
    /// An HTTP proxy for the relay connection. Unset reads `HTTPS_PROXY`/`HTTP_PROXY`.
    pub proxy_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    /// A host is bound and dialable at this node id.
    Ready { node_id: String },
    /// A host's home relay connected or dropped.
    Relay { url: String, connected: bool },
    /// A client accepts loopback connections on this port.
    Listening { port: u16 },
    /// A client's QUIC connection to the host is up, or moved to another path.
    Path { direct: bool, rtt_ms: u64 },
    /// A client's QUIC connection closed; the next loopback connection or warm dials again.
    Disconnected { reason: String },
    /// A client's forwarder stopped and accepts no more loopback connections: after its idle
    /// period without one, after `stop`, or after its listener kept failing.
    Stopped { reason: String },
}

pub type EventSink = mpsc::UnboundedSender<Event>;

pub fn parse_relays(relays: &[RelaySpec]) -> Result<RelayMap> {
    if relays.is_empty() {
        return Err("at least one relay is required".into());
    }
    relays
        .iter()
        .map(|relay| {
            let url: RelayUrl = relay.url.parse()?;
            let config = RelayConfig::from(url);
            Ok(match &relay.token {
                Some(token) if !token.is_empty() => config.with_auth_token(token),
                _ => config,
            })
        })
        .collect()
}

/// Binds an endpoint that only talks to the given relays and never publishes or looks up
/// addresses with a third party.
pub async fn bind(
    secret_key: SecretKey,
    network: &NetworkOptions,
    alpns: Vec<Vec<u8>>,
) -> Result<Endpoint> {
    bind_with(secret_key, network, alpns, None).await
}

async fn bind_with(
    secret_key: SecretKey,
    network: &NetworkOptions,
    alpns: Vec<Vec<u8>>,
    relay_tls: Option<iroh::tls::CaTlsConfig>,
) -> Result<Endpoint> {
    let transport = QuicTransportConfig::builder()
        // GSO makes some Android kernels and emulators fail sends with EIO and drop the path.
        .enable_segmentation_offload(false)
        .keep_alive_interval(KEEP_ALIVE)
        .max_idle_timeout(Some(IDLE_TIMEOUT.try_into()?))
        .build();
    let builder = Endpoint::builder(presets::Minimal)
        .secret_key(secret_key)
        .alpns(alpns)
        .relay_mode(RelayMode::Custom(parse_relays(&network.relays)?))
        .transport_config(transport)
        .dns_resolver(DnsResolver::custom(RelayResolver::new(&network.relays)?));
    let builder = match &network.proxy_url {
        Some(url) if !url.is_empty() => builder.proxy_url(url.parse()?),
        _ => builder.proxy_from_env(),
    };
    let builder = match relay_tls {
        Some(config) => builder.ca_tls_config(config),
        None => builder,
    };
    Ok(builder.bind().await?)
}

/// Loads the host's secret key, or creates it with owner-only permissions on first use, so the
/// node id that pairing pins survives restarts.
pub fn load_or_create_secret_key(path: &PathBuf) -> Result<SecretKey> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let bytes: [u8; 32] = bytes
                .as_slice()
                .try_into()
                .map_err(|_| "the iroh secret key file must hold 32 bytes")?;
            Ok(SecretKey::from_bytes(&bytes))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let key = SecretKey::generate();
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            write_private_file(path, &key.to_bytes())?;
            Ok(key)
        }
        Err(error) => Err(error.into()),
    }
}

#[cfg(unix)]
fn write_private_file(path: &PathBuf, bytes: &[u8]) -> Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    Ok(())
}

#[cfg(not(unix))]
fn write_private_file(path: &PathBuf, bytes: &[u8]) -> Result<()> {
    std::fs::write(path, bytes)?;
    Ok(())
}

/// Where a host hands each accepted stream: the server's private socket, never a TCP port,
/// so no bridged connection can look like a loopback client.
#[derive(Debug, Clone)]
pub struct Upstream(pub PathBuf);

impl Upstream {
    #[cfg(unix)]
    async fn connect(&self) -> std::io::Result<tokio::net::UnixStream> {
        tokio::net::UnixStream::connect(&self.0).await
    }

    #[cfg(windows)]
    async fn connect(&self) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
        tokio::net::windows::named_pipe::ClientOptions::new().open(&self.0)
    }
}

/// Accepts connections until the endpoint closes and bridges every stream to `upstream`.
pub async fn serve_host(endpoint: Endpoint, upstream: Upstream, events: EventSink) {
    let _ = events.send(Event::Ready {
        node_id: endpoint.id().to_string(),
    });
    tokio::spawn(report_home_relay(endpoint.clone(), events));
    while let Some(incoming) = endpoint.accept().await {
        let upstream = upstream.clone();
        tokio::spawn(async move {
            let Ok(connection) = incoming.await else {
                return;
            };
            if connection.alpn() != ALPN {
                connection.close(1u32.into(), b"unsupported protocol");
                return;
            }
            while let Ok((send, recv)) = connection.accept_bi().await {
                let upstream = upstream.clone();
                tokio::spawn(async move {
                    match upstream.connect().await {
                        Ok(stream) => splice(stream, send, recv).await,
                        Err(error) => {
                            eprintln!("t3-iroh: could not reach the local server: {error}");
                        }
                    }
                });
            }
        });
    }
}

async fn report_home_relay(endpoint: Endpoint, events: EventSink) {
    let mut watcher = endpoint.home_relay_status();
    let mut last: Vec<(String, bool)> = Vec::new();
    loop {
        let current: Vec<(String, bool)> = watcher
            .get()
            .iter()
            .map(|status| (status.url().to_string(), status.is_connected()))
            .collect();
        for (url, connected) in &current {
            if !last.contains(&(url.clone(), *connected)) {
                let _ = events.send(Event::Relay {
                    url: url.clone(),
                    connected: *connected,
                });
            }
        }
        last = current;
        tokio::select! {
            changed = watcher.updated() => if changed.is_err() { return },
            _ = endpoint.closed() => return,
        }
    }
}

/// Copies both directions until each side finishes, then lets the streams drop.
async fn splice<S>(stream: S, mut send: SendStream, mut recv: RecvStream)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (mut read, mut write) = tokio::io::split(stream);
    let outbound = async {
        let _ = tokio::io::copy(&mut read, &mut send).await;
        let _ = send.finish();
    };
    let inbound = async {
        let _ = tokio::io::copy(&mut recv, &mut write).await;
        let _ = write.shutdown().await;
    };
    tokio::join!(outbound, inbound);
}

/// One QUIC connection to a pinned host, dialed again on demand after it closes.
struct Link {
    endpoint: Endpoint,
    target: EndpointAddr,
    connection: Mutex<Option<Connection>>,
    events: EventSink,
}

impl Link {
    async fn connection(self: &Arc<Self>) -> Result<Connection> {
        let mut current = self.connection.lock().await;
        if let Some(connection) = current.as_ref()
            && connection.close_reason().is_none()
        {
            return Ok(connection.clone());
        }
        let connection = tokio::time::timeout(
            DIAL_TIMEOUT,
            self.endpoint.connect(self.target.clone(), ALPN),
        )
        .await
        .map_err(|_| "timed out dialing the host")??;
        tokio::spawn(report_paths(connection.clone(), self.events.clone()));
        *current = Some(connection.clone());
        Ok(connection)
    }

    async fn warm(self: &Arc<Self>) {
        if let Err(error) = self.connection().await {
            self.disconnected(error);
        }
    }

    fn disconnected(&self, error: impl std::fmt::Display) {
        let _ = self.events.send(Event::Disconnected {
            reason: error.to_string(),
        });
    }
}

async fn report_paths(connection: Connection, events: EventSink) {
    let mut last = None;
    loop {
        let selected = connection
            .paths()
            .iter()
            .find(|path| path.is_selected())
            .map(|path| (path.is_ip(), path.rtt()));
        if let Some((direct, rtt)) = selected
            && last != Some(direct)
        {
            last = Some(direct);
            let _ = events.send(Event::Path {
                direct,
                rtt_ms: rtt.as_millis() as u64,
            });
        }
        tokio::select! {
            reason = connection.closed() => {
                let _ = events.send(Event::Disconnected { reason: reason.to_string() });
                return;
            }
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
        }
    }
}

pub struct ClientOptions {
    pub node_id: EndpointId,
    /// Addresses the host reported for itself; the relay alone is enough to start.
    pub direct_addrs: Vec<SocketAddr>,
    pub network: NetworkOptions,
    pub listen: SocketAddr,
    /// Stops the forwarder once no loopback connection was open for this long, so an unused
    /// forwarder neither holds a relay connection nor keeps a QUIC connection alive.
    pub idle_stop: Option<Duration>,
}

/// A running loopback forwarder to one pinned host.
pub struct Client {
    pub port: u16,
    link: Arc<Link>,
    touched: Arc<std::sync::Mutex<Instant>>,
    stop: Arc<Notify>,
}

impl Client {
    /// Dials the host in the background unless the QUIC connection is already up.
    pub fn warm(&self) {
        *self.touched.lock().expect("touched lock") = Instant::now();
        let link = self.link.clone();
        tokio::spawn(async move { link.warm().await });
    }

    /// Closes the listener and the endpoint. Open loopback connections end with it.
    pub fn stop(&self) {
        self.stop.notify_one();
    }
}

/// Starts a loopback forwarder and warms the QUIC connection in the background.
pub async fn start_client(options: ClientOptions, events: EventSink) -> Result<Client> {
    start_client_with(options, events, None).await
}

async fn start_client_with(
    options: ClientOptions,
    events: EventSink,
    relay_tls: Option<iroh::tls::CaTlsConfig>,
) -> Result<Client> {
    let relays = parse_relays(&options.network.relays)?;
    let endpoint = bind_with(
        SecretKey::generate(),
        &options.network,
        Vec::new(),
        relay_tls,
    )
    .await?;
    let target = EndpointAddr::from_parts(
        options.node_id,
        options
            .direct_addrs
            .into_iter()
            .map(TransportAddr::Ip)
            .chain(
                relays
                    .urls::<Vec<RelayUrl>>()
                    .into_iter()
                    .map(TransportAddr::Relay),
            ),
    );
    let listener = TcpListener::bind(options.listen).await?;
    let port = listener.local_addr()?.port();
    let link = Arc::new(Link {
        endpoint,
        target,
        connection: Mutex::new(None),
        events: events.clone(),
    });
    let client = Client {
        port,
        link: link.clone(),
        touched: Arc::new(std::sync::Mutex::new(Instant::now())),
        stop: Arc::new(Notify::new()),
    };
    let _ = events.send(Event::Listening { port });
    client.warm();
    tokio::spawn(forward(
        listener,
        port,
        link,
        client.touched.clone(),
        client.stop.clone(),
        options.idle_stop,
    ));
    Ok(client)
}

/// Where a forwarder takes its loopback connections from; tests swap in failing listeners.
trait Acceptor: Send + 'static {
    fn accept(&mut self) -> impl Future<Output = std::io::Result<TcpStream>> + Send;
}

impl Acceptor for TcpListener {
    async fn accept(&mut self) -> std::io::Result<TcpStream> {
        TcpListener::accept(self).await.map(|(socket, _)| socket)
    }
}

/// How long the forwarder backs off after an accept error, by consecutive failures. EMFILE and
/// ECONNABORTED pass, so it keeps serving; a listener that fails this many times in a row
/// (under a minute) is broken, and the forwarder stops and says so.
fn accept_backoff(failures: u32) -> Option<Duration> {
    const MAX_FAILURES: u32 = 40;
    (failures < MAX_FAILURES).then(|| Duration::from_millis(10 << failures.min(7)))
}

async fn forward(
    mut listener: impl Acceptor,
    port: u16,
    link: Arc<Link>,
    touched: Arc<std::sync::Mutex<Instant>>,
    stop: Arc<Notify>,
    idle_stop: Option<Duration>,
) {
    let open = Arc::new(AtomicUsize::new(0));
    let touch = {
        let touched = touched.clone();
        move || *touched.lock().expect("touched lock") = Instant::now()
    };
    let mut failures = 0;
    let reason = loop {
        let idle_at = idle_stop.map(|idle| *touched.lock().expect("touched lock") + idle);
        tokio::select! {
            accepted = listener.accept() => {
                let socket = match accepted {
                    Ok(socket) => socket,
                    Err(error) => {
                        eprintln!("t3-iroh: accepting a loopback connection failed: {error}");
                        let Some(backoff) = accept_backoff(failures) else {
                            break format!("the loopback listener failed: {error}");
                        };
                        failures += 1;
                        tokio::time::sleep(backoff).await;
                        continue;
                    }
                };
                failures = 0;
                touch();
                let _ = socket.set_nodelay(true);
                let link = link.clone();
                let open = open.clone();
                let touch = touch.clone();
                open.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    bridge(socket, port, &link).await;
                    open.fetch_sub(1, Ordering::SeqCst);
                    touch();
                });
            }
            () = stop.notified() => break "stopped".to_owned(),
            () = sleep_until(idle_at) => {
                if open.load(Ordering::SeqCst) == 0 {
                    break "idle".to_owned();
                }
                touch();
            }
        }
    };
    drop(listener);
    let _ = link.events.send(Event::Stopped { reason });
    link.endpoint.close().await;
}

/// The longest first request head a loopback client may send before its bytes go to the host.
const MAX_HEAD_BYTES: usize = 16 * 1024;
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);

/// Sends one loopback connection to the host on its own stream once its first request names
/// this forwarder as its host. A web page that rebinds its own name to 127.0.0.1 can open the
/// port, but its browser sends that name in `Host`, so it never reaches the host.
async fn bridge(mut socket: TcpStream, port: u16, link: &Arc<Link>) {
    let head = match tokio::time::timeout(HEAD_TIMEOUT, read_head(&mut socket)).await {
        Ok(Ok(head)) if head_names_host(&head, port) => head,
        Ok(Ok(_)) => {
            let _ = socket
                .write_all(b"HTTP/1.1 421 Misdirected Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                .await;
            return;
        }
        _ => return,
    };
    match link.connection().await {
        Ok(connection) => match connection.open_bi().await {
            Ok((mut send, recv)) => {
                if send.write_all(&head).await.is_ok() {
                    splice(socket, send, recv).await;
                }
            }
            Err(error) => link.disconnected(error),
        },
        Err(error) => link.disconnected(error),
    }
}

/// Reads until the end of the first request head, and returns it with whatever followed it.
async fn read_head(socket: &mut TcpStream) -> std::io::Result<Vec<u8>> {
    let mut head = Vec::with_capacity(1024);
    loop {
        if head.windows(4).any(|window| window == b"\r\n\r\n") {
            return Ok(head);
        }
        if head.len() >= MAX_HEAD_BYTES || socket.read_buf(&mut head).await? == 0 {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
    }
}

fn head_names_host(head: &[u8], port: u16) -> bool {
    let Ok(text) = std::str::from_utf8(head) else {
        return false;
    };
    let Some((head, _)) = text.split_once("\r\n\r\n") else {
        return false;
    };
    let expected = format!("127.0.0.1:{port}");
    let mut hosts = head.split("\r\n").skip(1).filter_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim()
            .eq_ignore_ascii_case("host")
            .then(|| value.trim())
    });
    hosts.next() == Some(expected.as_str()) && hosts.next().is_none()
}

async fn sleep_until(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline.into()).await,
        None => std::future::pending().await,
    }
}

/// Answers lookups of a relay's name with the addresses its settings pin, and every other name
/// from the system resolver alone: iroh's default falls back to public DNS services when the
/// system resolver fails, which would send the relay's name to a third party.
///
/// Clash and Surge in Fake-IP mode answer every name from 198.18.0.0/15 and proxy only TCP behind
/// it, so QUIC address discovery to such an address never reaches the relay. Pinning the relay's
/// real address in its settings avoids that without asking anyone else.
#[derive(Debug, Clone)]
struct RelayResolver {
    system: DnsResolver,
    pinned: Arc<HashMap<String, Vec<IpAddr>>>,
}

pub fn is_fake_ip(address: Ipv4Addr) -> bool {
    let [a, b, ..] = address.octets();
    a == 198 && (b == 18 || b == 19)
}

fn only_v4(addresses: impl IntoIterator<Item = IpAddr>) -> Vec<Ipv4Addr> {
    addresses
        .into_iter()
        .filter_map(|address| match address {
            IpAddr::V4(address) => Some(address),
            IpAddr::V6(_) => None,
        })
        .collect()
}

fn only_v6(addresses: impl IntoIterator<Item = IpAddr>) -> Vec<Ipv6Addr> {
    addresses
        .into_iter()
        .filter_map(|address| match address {
            IpAddr::V6(address) => Some(address),
            IpAddr::V4(_) => None,
        })
        .collect()
}

fn host_key(host: &str) -> String {
    host.trim_end_matches('.').to_ascii_lowercase()
}

impl RelayResolver {
    fn new(relays: &[RelaySpec]) -> Result<Self> {
        let mut pinned = HashMap::new();
        for relay in relays.iter().filter(|relay| !relay.addresses.is_empty()) {
            let url: RelayUrl = relay.url.parse()?;
            let host = url.host_str().ok_or("a relay URL needs a host")?;
            pinned.insert(host_key(host), relay.addresses.clone());
        }
        Ok(Self::with_pinned(Arc::new(pinned)))
    }

    fn with_pinned(pinned: Arc<HashMap<String, Vec<IpAddr>>>) -> Self {
        Self {
            system: DnsResolver::builder()
                .with_system_defaults()
                .disable_fallback()
                .build(),
            pinned,
        }
    }

    fn pinned(&self, host: &str) -> Option<&Vec<IpAddr>> {
        self.pinned.get(&host_key(host))
    }
}

impl Resolver for RelayResolver {
    fn lookup_ipv4(
        &self,
        host: String,
    ) -> n0_future::boxed::BoxFuture<std::result::Result<BoxIter<Ipv4Addr>, DnsError>> {
        let this = self.clone();
        Box::pin(async move {
            let answers = match this.pinned(&host) {
                Some(addresses) => only_v4(addresses.iter().copied()),
                None => {
                    let answers =
                        only_v4(this.system.lookup_ipv4(host.clone(), DNS_TIMEOUT).await?);
                    if !answers.is_empty() && answers.iter().all(|address| is_fake_ip(*address)) {
                        eprintln!(
                            "t3-iroh: {host} resolves to a Fake-IP address; set the relay's IP address in its settings"
                        );
                    }
                    answers
                }
            };
            Ok(Box::new(answers.into_iter()) as BoxIter<Ipv4Addr>)
        })
    }

    fn lookup_ipv6(
        &self,
        host: String,
    ) -> n0_future::boxed::BoxFuture<std::result::Result<BoxIter<Ipv6Addr>, DnsError>> {
        let this = self.clone();
        Box::pin(async move {
            let answers = match this.pinned(&host) {
                Some(addresses) => only_v6(addresses.iter().copied()),
                None => only_v6(this.system.lookup_ipv6(host, DNS_TIMEOUT).await?),
            };
            Ok(Box::new(answers.into_iter()) as BoxIter<Ipv6Addr>)
        })
    }

    fn lookup_txt(
        &self,
        host: String,
    ) -> n0_future::boxed::BoxFuture<std::result::Result<BoxIter<TxtRecordData>, DnsError>> {
        let system = self.system.clone();
        Box::pin(async move {
            let records: Vec<TxtRecordData> = system.lookup_txt(host, DNS_TIMEOUT).await?.collect();
            Ok(Box::new(records.into_iter()) as BoxIter<TxtRecordData>)
        })
    }

    fn clear_cache(&self) {
        self.system.clear_cache();
    }

    fn reset(&self) -> Box<dyn Resolver> {
        Box::new(Self::with_pinned(self.pinned.clone()))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    async fn relay() -> (RelaySpec, iroh_relay::server::Server) {
        let (_map, url, server) = iroh::test_utils::run_relay_server().await.unwrap();
        (
            RelaySpec {
                url: url.to_string(),
                token: None,
                addresses: Vec::new(),
            },
            server,
        )
    }

    /// Admits only clients that present the shared token, as `access.shared_token` does.
    #[derive(Debug)]
    struct SharedToken(&'static str);

    impl iroh_relay::server::AccessControl for SharedToken {
        async fn on_connect(
            &self,
            request: &iroh_relay::server::ClientRequest,
        ) -> iroh_relay::server::Access {
            match request.auth_token() {
                Some(token) if token == self.0 => iroh_relay::server::Access::Allow,
                _ => iroh_relay::server::Access::Deny { reason: None },
            }
        }
    }

    async fn guarded_relay(token: &'static str) -> (RelaySpec, iroh_relay::server::Server) {
        let (_map, url, server) =
            iroh::test_utils::run_relay_server_with_access(true, Arc::new(SharedToken(token)))
                .await
                .unwrap();
        (
            RelaySpec {
                url: url.to_string(),
                token: Some(token.to_owned()),
                addresses: Vec::new(),
            },
            server,
        )
    }

    /// A stand-in for the server's private socket: answers each connection with its own bytes.
    fn echo_upstream(dir: &std::path::Path) -> Upstream {
        let path = dir.join("http.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let (mut read, mut write) = stream.split();
                    let _ = tokio::io::copy(&mut read, &mut write).await;
                });
            }
        });
        Upstream(path)
    }

    async fn start_host(relay: &RelaySpec, upstream: Upstream) -> (Endpoint, EndpointId) {
        let network = NetworkOptions {
            relays: vec![relay.clone()],
            proxy_url: None,
        };
        let endpoint = bind_with(
            SecretKey::generate(),
            &network,
            vec![ALPN.to_vec()],
            Some(iroh::tls::CaTlsConfig::insecure_skip_verify()),
        )
        .await
        .unwrap();
        let id = endpoint.id();
        let (events, _received) = mpsc::unbounded_channel();
        tokio::spawn(serve_host(endpoint.clone(), upstream, events));
        (endpoint, id)
    }

    async fn start_forwarder(
        relay: &RelaySpec,
        node_id: EndpointId,
        idle_stop: Option<Duration>,
    ) -> (Client, mpsc::UnboundedReceiver<Event>) {
        let (events, received) = mpsc::unbounded_channel();
        let client = start_client_with(
            ClientOptions {
                node_id,
                direct_addrs: Vec::new(),
                network: NetworkOptions {
                    relays: vec![relay.clone()],
                    proxy_url: None,
                },
                listen: SocketAddr::from(([127, 0, 0, 1], 0)),
                idle_stop,
            },
            events,
            Some(iroh::tls::CaTlsConfig::insecure_skip_verify()),
        )
        .await
        .unwrap();
        (client, received)
    }

    /// A request head naming the forwarder as its host, then `body`.
    fn request(port: u16, body: &[u8]) -> Vec<u8> {
        [
            format!("POST / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes(),
            body,
        ]
        .concat()
    }

    async fn round_trip(port: u16, message: &[u8]) -> Vec<u8> {
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        socket.write_all(message).await.unwrap();
        socket.shutdown().await.unwrap();
        let mut answer = Vec::new();
        socket.read_to_end(&mut answer).await.unwrap();
        answer
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn each_loopback_connection_reaches_the_host_socket_on_its_own_stream() {
        let dir = tempdir();
        let (relay, _server) = relay().await;
        let (_host, node_id) = start_host(&relay, echo_upstream(dir.path())).await;
        let (client, _events) = start_forwarder(&relay, node_id, None).await;
        let port = client.port;

        let small = request(port, b"");
        let large = request(port, &vec![7u8; 1 << 20]);
        let (first, second) = tokio::join!(round_trip(port, &small), round_trip(port, &large));
        assert_eq!(first, small);
        assert_eq!(second, large);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_forwarder_dials_again_after_the_host_restarts() {
        let dir = tempdir();
        let (relay, _server) = relay().await;
        let upstream = echo_upstream(dir.path());
        let secret_key = SecretKey::generate();
        let network = NetworkOptions {
            relays: vec![relay.clone()],
            proxy_url: None,
        };
        let host = bind_with(
            secret_key.clone(),
            &network,
            vec![ALPN.to_vec()],
            Some(iroh::tls::CaTlsConfig::insecure_skip_verify()),
        )
        .await
        .unwrap();
        let (events, _received) = mpsc::unbounded_channel();
        tokio::spawn(serve_host(host.clone(), upstream.clone(), events));
        let (client, mut client_events) = start_forwarder(&relay, secret_key.public(), None).await;
        let port = client.port;
        assert_eq!(
            round_trip(port, &request(port, b"one")).await,
            request(port, b"one")
        );

        host.close().await;
        loop {
            if let Some(Event::Disconnected { .. }) = client_events.recv().await {
                break;
            }
        }
        let restarted = bind_with(
            secret_key,
            &network,
            vec![ALPN.to_vec()],
            Some(iroh::tls::CaTlsConfig::insecure_skip_verify()),
        )
        .await
        .unwrap();
        let (events, _received) = mpsc::unbounded_channel();
        tokio::spawn(serve_host(restarted, upstream, events));
        assert_eq!(
            round_trip(port, &request(port, b"two")).await,
            request(port, b"two")
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_unused_forwarder_stops_after_its_idle_period_but_not_while_a_connection_is_open() {
        let dir = tempdir();
        let (relay, _server) = relay().await;
        let (_host, node_id) = start_host(&relay, echo_upstream(dir.path())).await;
        let idle = Duration::from_millis(600);
        let (client, mut events) = start_forwarder(&relay, node_id, Some(idle)).await;

        let mut held = tokio::net::TcpStream::connect(("127.0.0.1", client.port))
            .await
            .unwrap();
        let held_request = request(client.port, b"held");
        held.write_all(&held_request).await.unwrap();
        let mut echoed = vec![0u8; held_request.len()];
        held.read_exact(&mut echoed).await.unwrap();
        tokio::time::sleep(idle * 3).await;
        assert!(
            std::iter::from_fn(|| events.try_recv().ok())
                .all(|event| !matches!(event, Event::Stopped { .. })),
            "stopped while a loopback connection was open"
        );

        drop(held);
        let stopped = tokio::time::timeout(idle * 4, async {
            while let Some(event) = events.recv().await {
                if let Event::Stopped { reason } = event {
                    return reason == "idle";
                }
            }
            false
        })
        .await;
        assert_eq!(stopped, Ok(true));
        assert!(
            tokio::net::TcpStream::connect(("127.0.0.1", client.port))
                .await
                .is_err()
        );
    }

    /// A listener whose first accepts fail, as they do once the process runs out of descriptors.
    struct FailingFirst {
        listener: TcpListener,
        failures: usize,
    }

    impl Acceptor for FailingFirst {
        async fn accept(&mut self) -> std::io::Result<TcpStream> {
            if self.failures > 0 {
                self.failures -= 1;
                return Err(std::io::Error::from_raw_os_error(24)); // EMFILE
            }
            Acceptor::accept(&mut self.listener).await
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_forwarder_keeps_serving_after_accept_errors_and_reports_every_stop() {
        let dir = tempdir();
        let (relay, _server) = relay().await;
        let (_host, node_id) = start_host(&relay, echo_upstream(dir.path())).await;
        let (client, mut events) = start_forwarder(&relay, node_id, None).await;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let stop = Arc::new(Notify::new());
        tokio::spawn(forward(
            FailingFirst {
                listener,
                failures: 3,
            },
            port,
            client.link.clone(),
            Arc::new(std::sync::Mutex::new(Instant::now())),
            stop.clone(),
            None,
        ));

        assert_eq!(
            round_trip(port, &request(port, b"after")).await,
            request(port, b"after")
        );
        stop.notify_one();
        let stopped = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = events.recv().await {
                if let Event::Stopped { reason } = event {
                    return reason;
                }
            }
            String::new()
        })
        .await;
        assert_eq!(stopped.as_deref(), Ok("stopped"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_forwarder_only_bridges_requests_that_name_it_as_their_host() {
        let dir = tempdir();
        let (relay, _server) = relay().await;
        let (_host, node_id) = start_host(&relay, echo_upstream(dir.path())).await;
        let (client, _events) = start_forwarder(&relay, node_id, None).await;
        let port = client.port;

        let rebound = format!("GET / HTTP/1.1\r\nHost: attacker.example:{port}\r\n\r\n");
        let answer = round_trip(port, rebound.as_bytes()).await;
        assert!(
            answer.starts_with(b"HTTP/1.1 421"),
            "{}",
            String::from_utf8_lossy(&answer)
        );
        let doubled =
            format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nhost: attacker.example\r\n\r\n");
        assert!(
            round_trip(port, doubled.as_bytes())
                .await
                .starts_with(b"HTTP/1.1 421")
        );
        assert_eq!(
            round_trip(port, &request(port, b"ok")).await,
            request(port, b"ok")
        );
    }

    /// Waits for the forwarder to report that it could not reach its host.
    async fn gives_up(events: &mut mpsc::UnboundedReceiver<Event>) -> bool {
        tokio::time::timeout(DIAL_TIMEOUT + Duration::from_secs(5), async {
            while let Some(event) = events.recv().await {
                if matches!(event, Event::Disconnected { .. }) {
                    return true;
                }
                if matches!(event, Event::Path { .. }) {
                    return false;
                }
            }
            false
        })
        .await
        .unwrap_or(false)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_forwarder_never_reaches_a_host_other_than_the_node_id_it_pins() {
        let dir = tempdir();
        let (relay, _server) = relay().await;
        let (_host, _node_id) = start_host(&relay, echo_upstream(dir.path())).await;
        let (client, mut events) =
            start_forwarder(&relay, SecretKey::generate().public(), None).await;

        assert!(gives_up(&mut events).await, "dialed a host it did not pin");
        let mut socket = TcpStream::connect(("127.0.0.1", client.port))
            .await
            .unwrap();
        socket
            .write_all(&request(client.port, b"secret"))
            .await
            .unwrap();
        socket.shutdown().await.unwrap();
        let mut answer = Vec::new();
        let _ = socket.read_to_end(&mut answer).await;
        assert!(answer.is_empty(), "the wrong host answered");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_relay_that_wants_its_token_turns_away_a_client_without_it() {
        let dir = tempdir();
        let (relay, _server) = guarded_relay("shared-secret").await;
        let (_host, node_id) = start_host(&relay, echo_upstream(dir.path())).await;
        let (with_token, _events) = start_forwarder(&relay, node_id, None).await;
        assert_eq!(
            round_trip(with_token.port, &request(with_token.port, b"in")).await,
            request(with_token.port, b"in")
        );

        let tokenless = RelaySpec {
            token: None,
            ..relay.clone()
        };
        let (without_token, mut events) = start_forwarder(&tokenless, node_id, None).await;
        assert!(
            gives_up(&mut events).await,
            "a relay with an access token admitted a client without it"
        );
        let answer = round_trip(without_token.port, &request(without_token.port, b"out")).await;
        assert!(
            answer.is_empty(),
            "the host answered through a relay that denied the client"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_host_refuses_other_protocols() {
        let dir = tempdir();
        let (relay, _server) = relay().await;
        let (_host, node_id) = start_host(&relay, echo_upstream(dir.path())).await;
        let network = NetworkOptions {
            relays: vec![relay.clone()],
            proxy_url: None,
        };
        let client = bind_with(
            SecretKey::generate(),
            &network,
            Vec::new(),
            Some(iroh::tls::CaTlsConfig::insecure_skip_verify()),
        )
        .await
        .unwrap();
        let target =
            EndpointAddr::from_parts(node_id, [TransportAddr::Relay(relay.url.parse().unwrap())]);
        assert!(client.connect(target, b"other/1").await.is_err());
    }

    #[tokio::test]
    async fn a_relay_name_resolves_to_its_pinned_address_and_nothing_falls_back_to_public_dns() {
        let resolver = RelayResolver::new(&[RelaySpec {
            url: "https://Relay.Example.invalid".into(),
            token: None,
            addresses: vec![
                "203.0.113.7".parse().unwrap(),
                "2001:db8::7".parse().unwrap(),
            ],
        }])
        .unwrap();

        let v4: Vec<Ipv4Addr> = resolver
            .lookup_ipv4("relay.example.invalid.".into())
            .await
            .unwrap()
            .collect();
        let v6: Vec<Ipv6Addr> = resolver
            .lookup_ipv6("relay.example.invalid".into())
            .await
            .unwrap()
            .collect();
        assert_eq!(v4, [Ipv4Addr::new(203, 0, 113, 7)]);
        assert_eq!(v6, ["2001:db8::7".parse::<Ipv6Addr>().unwrap()]);
        // iroh's default fallback tier lists Cloudflare, Google and Quad9.
        assert!(format!("{:?}", resolver.system).contains("fallback_nameservers: []"));
    }

    #[test]
    fn fake_ip_range_is_198_18_0_0_15() {
        assert!(is_fake_ip(Ipv4Addr::new(198, 18, 0, 2)));
        assert!(is_fake_ip(Ipv4Addr::new(198, 19, 14, 217)));
        assert!(!is_fake_ip(Ipv4Addr::new(198, 20, 0, 1)));
        assert!(!is_fake_ip(Ipv4Addr::new(1, 1, 1, 1)));
    }

    #[test]
    fn a_secret_key_file_keeps_the_node_id_and_is_owner_only() {
        let dir = tempdir();
        let path = dir.path().join("iroh").join("secret.key");
        let first = load_or_create_secret_key(&path).unwrap();
        let second = load_or_create_secret_key(&path).unwrap();
        assert_eq!(first.public(), second.public());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    struct TempDir(PathBuf);
    impl TempDir {
        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tempdir() -> TempDir {
        static COUNTER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        // Short: macOS caps Unix socket paths at 104 bytes.
        let path = PathBuf::from("/tmp").join(format!(
            "t3i-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).unwrap();
        TempDir(path)
    }
}
