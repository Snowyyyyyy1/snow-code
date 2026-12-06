//! Thin wrapper around iroh that carries Snow Code's own HTTP and WebSocket bytes over QUIC.
//!
//! A host bridges every QUIC bidirectional stream to one connection on the server's private
//! socket, so the server sees an ordinary HTTP client and applies its normal bearer auth. A
//! client listens on loopback and maps every accepted TCP connection to one stream on a single
//! QUIC connection to the pinned host, which iroh upgrades from relayed to direct when a hole
//! punch succeeds. Nothing here dials n0's relays or address lookup services: every relay comes
//! from the caller, and peers are dialed by the node id and relay that pairing pinned.

use std::{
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
    dns::{
        BoxIter, DnsError, DnsResolver, FallbackMode, NameserverConfig, Resolver, TxtRecordData,
    },
    endpoint::{Connection, QuicTransportConfig, RecvStream, SendStream, presets},
};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    net::TcpListener,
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
    /// A client stopped because no loopback connection was open for its idle period.
    Idle,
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
        .dns_resolver(DnsResolver::custom(FakeIpAwareResolver::new()));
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
        link,
        client.touched.clone(),
        client.stop.clone(),
        options.idle_stop,
    ));
    Ok(client)
}

async fn forward(
    listener: TcpListener,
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
    loop {
        let idle_at = idle_stop.map(|idle| *touched.lock().expect("touched lock") + idle);
        tokio::select! {
            accepted = listener.accept() => {
                let Ok((socket, _)) = accepted else { break };
                touch();
                let _ = socket.set_nodelay(true);
                let link = link.clone();
                let open = open.clone();
                let touch = touch.clone();
                open.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    match link.connection().await {
                        Ok(connection) => match connection.open_bi().await {
                            Ok((send, recv)) => splice(socket, send, recv).await,
                            Err(error) => link.disconnected(error),
                        },
                        Err(error) => link.disconnected(error),
                    }
                    open.fetch_sub(1, Ordering::SeqCst);
                    touch();
                });
            }
            () = stop.notified() => break,
            () = sleep_until(idle_at) => {
                if open.load(Ordering::SeqCst) == 0 {
                    let _ = link.events.send(Event::Idle);
                    break;
                }
                touch();
            }
        }
    }
    drop(listener);
    link.endpoint.close().await;
}

async fn sleep_until(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline.into()).await,
        None => std::future::pending().await,
    }
}

/// Clash and Surge answer every name from 198.18.0.0/15 in Fake-IP mode and proxy the TCP
/// connection behind it. UDP to such an address never reaches the relay, so QUIC address
/// discovery and hole punching fail. When the system resolver answers only from that range,
/// this resolver asks DNS-over-HTTPS resolvers by IP for the real addresses instead.
#[derive(Debug, Clone)]
struct FakeIpAwareResolver {
    system: DnsResolver,
    direct: DnsResolver,
}

/// Public DNS-over-HTTPS resolvers, dialed by IP so no Fake-IP answer can redirect them.
const DIRECT_DOH_RESOLVERS: [IpAddr; 2] = [
    IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)),
    IpAddr::V4(Ipv4Addr::new(223, 5, 5, 5)),
];

pub fn is_fake_ip(address: Ipv4Addr) -> bool {
    let [a, b, ..] = address.octets();
    a == 198 && (b == 18 || b == 19)
}

impl FakeIpAwareResolver {
    fn new() -> Self {
        Self {
            system: DnsResolver::builder().with_system_defaults().build(),
            direct: DIRECT_DOH_RESOLVERS
                .into_iter()
                .fold(DnsResolver::builder(), |builder, address| {
                    builder.add_nameserver_config(NameserverConfig::https(address))
                })
                .with_fallback_mode(FallbackMode::Never)
                .build(),
        }
    }

    async fn system_answers_fake_ip(&self, host: &str) -> Option<Vec<Ipv4Addr>> {
        let answers: Vec<Ipv4Addr> = self
            .system
            .lookup_ipv4(host, DNS_TIMEOUT)
            .await
            .ok()?
            .filter_map(|address| match address {
                IpAddr::V4(address) => Some(address),
                IpAddr::V6(_) => None,
            })
            .collect();
        (!answers.is_empty() && answers.iter().all(|address| is_fake_ip(*address)))
            .then_some(answers)
    }
}

impl Resolver for FakeIpAwareResolver {
    fn lookup_ipv4(
        &self,
        host: String,
    ) -> n0_future::boxed::BoxFuture<std::result::Result<BoxIter<Ipv4Addr>, DnsError>> {
        let this = self.clone();
        Box::pin(async move {
            let resolver = if this.system_answers_fake_ip(&host).await.is_some() {
                &this.direct
            } else {
                &this.system
            };
            let answers: Vec<Ipv4Addr> = resolver
                .lookup_ipv4(host, DNS_TIMEOUT)
                .await?
                .filter_map(|address| match address {
                    IpAddr::V4(address) => Some(address),
                    IpAddr::V6(_) => None,
                })
                .collect();
            Ok(Box::new(answers.into_iter()) as BoxIter<Ipv4Addr>)
        })
    }

    fn lookup_ipv6(
        &self,
        host: String,
    ) -> n0_future::boxed::BoxFuture<std::result::Result<BoxIter<Ipv6Addr>, DnsError>> {
        let this = self.clone();
        Box::pin(async move {
            let resolver = if this.system_answers_fake_ip(&host).await.is_some() {
                &this.direct
            } else {
                &this.system
            };
            let answers: Vec<Ipv6Addr> = resolver
                .lookup_ipv6(host, DNS_TIMEOUT)
                .await?
                .filter_map(|address| match address {
                    IpAddr::V6(address) => Some(address),
                    IpAddr::V4(_) => None,
                })
                .collect();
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
        self.direct.clear_cache();
    }

    fn reset(&self) -> Box<dyn Resolver> {
        Box::new(Self::new())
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

        let large = vec![7u8; 1 << 20];
        let (first, second) = tokio::join!(
            round_trip(port, b"GET /a HTTP/1.1\r\n\r\n"),
            round_trip(port, &large),
        );
        assert_eq!(first, b"GET /a HTTP/1.1\r\n\r\n");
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
        assert_eq!(round_trip(port, b"one").await, b"one");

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
        assert_eq!(round_trip(port, b"two").await, b"two");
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
        held.write_all(b"held").await.unwrap();
        let mut echoed = [0u8; 4];
        held.read_exact(&mut echoed).await.unwrap();
        tokio::time::sleep(idle * 3).await;
        assert!(
            std::iter::from_fn(|| events.try_recv().ok()).all(|event| event != Event::Idle),
            "stopped while a loopback connection was open"
        );

        drop(held);
        let stopped = tokio::time::timeout(idle * 4, async {
            while let Some(event) = events.recv().await {
                if event == Event::Idle {
                    return true;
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
