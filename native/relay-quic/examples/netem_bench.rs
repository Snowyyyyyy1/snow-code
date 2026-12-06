//! Compares a TLS+yamux TCP connection (the shape of the TCP multiplexed relay link) with QUIC
//! under the same netem conditions. Both ends run in this process over loopback; netem on `lo`
//! supplies delay, loss and a bandwidth cap. See `bench/run.sh`.
//!
//!   netem_bench <tcp|quic-cubic|quic-bbr> [scenario...]
//!
//! Scenarios: establish, open, bulk, hol, light. Each prints one JSON line.

use std::{
    future::poll_fn,
    net::SocketAddr,
    sync::Arc,
    task::Poll,
    time::{Duration, Instant},
};

use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use snw_relay_quic::{
    config::{Congestion, Tuning},
    proto,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot},
};
use tokio_util::compat::{FuturesAsyncReadCompatExt, TokioAsyncReadCompatExt};

type Reader = Box<dyn AsyncRead + Unpin + Send>;
type Writer = Box<dyn AsyncWrite + Unpin + Send>;

const SECRET: &str = "bench-secret";
const MESSAGE: usize = 64;
const MIB: u64 = 1024 * 1024;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Tcp,
    Quic(Congestion),
}

/// A yamux connection driven by its own task, since yamux makes progress only while polled.
struct Mux {
    open: mpsc::UnboundedSender<oneshot::Sender<yamux::Stream>>,
    incoming: mpsc::UnboundedReceiver<yamux::Stream>,
}

fn drive<T>(mut connection: yamux::Connection<T>) -> Mux
where
    T: futures::AsyncRead + futures::AsyncWrite + Unpin + Send + 'static,
{
    let (open, mut open_requests) = mpsc::unbounded_channel::<oneshot::Sender<yamux::Stream>>();
    let (incoming_tx, incoming) = mpsc::unbounded_channel();
    let mut waiting: std::collections::VecDeque<oneshot::Sender<yamux::Stream>> =
        Default::default();
    tokio::spawn(poll_fn(move |cx| {
        while let Poll::Ready(Some(request)) = open_requests.poll_recv(cx) {
            waiting.push_back(request);
        }
        while !waiting.is_empty() {
            match connection.poll_new_outbound(cx) {
                Poll::Ready(Ok(stream)) => drop(waiting.pop_front().unwrap().send(stream)),
                Poll::Ready(Err(_)) => return Poll::Ready(()),
                Poll::Pending => break,
            }
        }
        loop {
            match connection.poll_next_inbound(cx) {
                Poll::Ready(Some(Ok(stream))) => drop(incoming_tx.send(stream)),
                Poll::Ready(_) => return Poll::Ready(()),
                Poll::Pending => return Poll::Pending,
            }
        }
    }));
    Mux { open, incoming }
}

enum Conn {
    Quic(quinn::Connection),
    Tcp(Mux),
}

fn split_quic(streams: (quinn::SendStream, quinn::RecvStream)) -> (Reader, Writer) {
    (Box::new(streams.1), Box::new(streams.0))
}

fn split_mux(stream: yamux::Stream) -> (Reader, Writer) {
    let (read, write) = tokio::io::split(stream.compat());
    (Box::new(read), Box::new(write))
}

impl Conn {
    async fn open(&mut self) -> (Reader, Writer) {
        match self {
            Conn::Quic(connection) => split_quic(connection.open_bi().await.unwrap()),
            Conn::Tcp(mux) => {
                let (reply, stream) = oneshot::channel();
                mux.open.send(reply).unwrap();
                split_mux(stream.await.unwrap())
            }
        }
    }

    async fn accept(&mut self) -> Option<(Reader, Writer)> {
        match self {
            Conn::Quic(connection) => connection.accept_bi().await.ok().map(split_quic),
            Conn::Tcp(mux) => mux.incoming.recv().await.map(split_mux),
        }
    }
}

struct Pki {
    server: Arc<rustls::ServerConfig>,
    client: Arc<rustls::ClientConfig>,
}

#[allow(deprecated)]
fn pki(alpn: &[u8]) -> Pki {
    let certified = rcgen::generate_simple_self_signed(vec!["relay.test".to_string()]).unwrap();
    let cert = CertificateDer::from(certified.cert.der().to_vec());
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(certified.key_pair.serialize_der()));
    let provider = || Arc::new(rustls::crypto::ring::default_provider());
    let mut server = rustls::ServerConfig::builder_with_provider(provider())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert.clone()], key)
        .unwrap();
    server.alpn_protocols = vec![alpn.to_vec()];
    let mut roots = rustls::RootCertStore::empty();
    roots.add(cert).unwrap();
    let mut client = rustls::ClientConfig::builder_with_provider(provider())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    client.alpn_protocols = vec![alpn.to_vec()];
    Pki {
        server: Arc::new(server),
        client: Arc::new(client),
    }
}

fn tuning(congestion: Congestion) -> Tuning {
    Tuning {
        congestion,
        keep_alive_ms: 5_000,
        idle_timeout_ms: 60_000,
    }
}

/// yamux tunes each stream window up from 256 KiB, as the mux contract allows a receiver to do.
fn yamux_config() -> yamux::Config {
    yamux::Config::default()
}

/// The relay end: accepts one host connection and authenticates it.
async fn serve_one(
    kind: Kind,
    pki: Arc<PkiHandle>,
    listen: SocketAddr,
    ready: oneshot::Sender<SocketAddr>,
) -> Conn {
    match kind {
        Kind::Tcp => {
            let listener = TcpListener::bind(listen).await.unwrap();
            ready.send(listener.local_addr().unwrap()).unwrap();
            let (tcp, _) = listener.accept().await.unwrap();
            tcp.set_nodelay(true).unwrap();
            let mut tls = tokio_rustls::TlsAcceptor::from(pki.tcp.server.clone())
                .accept(tcp)
                .await
                .unwrap();
            proto::read_line(&mut tls, 1024).await.unwrap();
            tls.write_all(b"ok\n").await.unwrap();
            tls.flush().await.unwrap();
            Conn::Tcp(drive(yamux::Connection::new(
                tls.compat(),
                yamux_config(),
                yamux::Mode::Server,
            )))
        }
        Kind::Quic(congestion) => {
            let mut config = quinn::ServerConfig::with_crypto(Arc::new(
                QuicServerConfig::try_from(pki.quic.server.clone()).unwrap(),
            ));
            config.transport_config(tuning(congestion).transport(8));
            let endpoint = quinn::Endpoint::server(config, listen).unwrap();
            ready.send(endpoint.local_addr().unwrap()).unwrap();
            let connection = endpoint.accept().await.unwrap().await.unwrap();
            let (mut send, mut recv) = connection.accept_bi().await.unwrap();
            proto::read_line(&mut recv, 1024).await.unwrap();
            send.write_all(b"ok\n").await.unwrap();
            send.finish().unwrap();
            std::mem::forget(endpoint);
            Conn::Quic(connection)
        }
    }
}

/// The host end: dials, authenticates, and reports how long that took.
async fn dial(
    kind: Kind,
    address: SocketAddr,
    pki_source: &PkiHandle,
) -> (Conn, Duration, Option<quinn::Endpoint>) {
    let started = Instant::now();
    let mut host_endpoint = None;
    let conn = match kind {
        Kind::Tcp => {
            let tcp = TcpStream::connect(address).await.unwrap();
            tcp.set_nodelay(true).unwrap();
            let name = rustls::pki_types::ServerName::try_from("relay.test").unwrap();
            let mut tls = tokio_rustls::TlsConnector::from(pki_source.tcp.client.clone())
                .connect(name, tcp)
                .await
                .unwrap();
            tls.write_all(proto::auth_line(SECRET).as_bytes())
                .await
                .unwrap();
            proto::read_line(&mut tls, 1024).await.unwrap();
            Conn::Tcp(drive(yamux::Connection::new(
                tls.compat(),
                yamux_config(),
                yamux::Mode::Client,
            )))
        }
        Kind::Quic(congestion) => {
            let mut endpoint = quinn::Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
            let mut config = quinn::ClientConfig::new(Arc::new(
                QuicClientConfig::try_from(pki_source.quic.client.clone()).unwrap(),
            ));
            config.transport_config(tuning(congestion).transport(1024));
            endpoint.set_default_client_config(config);
            let connection = endpoint
                .connect(address, "relay.test")
                .unwrap()
                .await
                .unwrap();
            let (mut send, mut recv) = connection.open_bi().await.unwrap();
            send.write_all(proto::auth_line(SECRET).as_bytes())
                .await
                .unwrap();
            send.finish().unwrap();
            proto::read_line(&mut recv, 1024).await.unwrap();
            host_endpoint = Some(endpoint);
            Conn::Quic(connection)
        }
    };
    (conn, started.elapsed(), host_endpoint)
}

/// Both sides must trust one certificate, so the server and client share these.
struct PkiHandle {
    tcp: Pki,
    quic: Pki,
}

#[derive(Clone, Copy)]
enum Request {
    Echo,
    Bulk(u64),
    Endless,
}

/// The host's job for each stream the relay opens.
async fn serve_streams(mut conn: Conn) {
    while let Some((mut read, mut write)) = conn.accept().await {
        tokio::spawn(async move {
            let mut head = [0u8; 9];
            if read.read_exact(&mut head).await.is_err() {
                return;
            }
            let length = u64::from_be_bytes(head[1..].try_into().unwrap());
            match head[0] {
                b'E' => {
                    let mut message = [0u8; MESSAGE];
                    while read.read_exact(&mut message).await.is_ok() {
                        if write.write_all(&message).await.is_err() {
                            return;
                        }
                    }
                }
                b'B' | b'N' => {
                    let chunk = vec![0x5au8; 16 * 1024];
                    let mut left = if head[0] == b'B' { length } else { u64::MAX };
                    while left > 0 {
                        let take = left.min(chunk.len() as u64) as usize;
                        if write.write_all(&chunk[..take]).await.is_err() {
                            return;
                        }
                        left -= take as u64;
                    }
                    let _ = write.shutdown().await;
                }
                _ => {}
            }
        });
    }
}

async fn start(conn: &mut Conn, request: Request) -> (Reader, Writer) {
    let (read, mut write) = conn.open().await;
    let mut head = [0u8; 9];
    match request {
        Request::Echo => head[0] = b'E',
        Request::Bulk(length) => {
            head[0] = b'B';
            head[1..].copy_from_slice(&length.to_be_bytes());
        }
        Request::Endless => head[0] = b'N',
    }
    write.write_all(&head).await.unwrap();
    (read, write)
}

fn percentile(sorted: &[f64], fraction: f64) -> f64 {
    if sorted.is_empty() {
        return f64::NAN;
    }
    sorted[((sorted.len() - 1) as f64 * fraction).round() as usize]
}

fn summarize(mut millis: Vec<f64>) -> serde_json::Value {
    millis.sort_by(|a, b| a.partial_cmp(b).unwrap());
    serde_json::json!({
        "n": millis.len(),
        "p50": percentile(&millis, 0.5),
        "p90": percentile(&millis, 0.9),
        "p99": percentile(&millis, 0.99),
        "max": millis.last().copied().unwrap_or(f64::NAN),
    })
}

/// A request/response loop on one stream, one message per tick.
async fn probe(mut read: Reader, mut write: Writer, tick: Duration, until: Instant) -> Vec<f64> {
    let mut samples = Vec::new();
    let message = [7u8; MESSAGE];
    let mut reply = [0u8; MESSAGE];
    let mut next = Instant::now();
    while Instant::now() < until {
        let sent = Instant::now();
        write.write_all(&message).await.unwrap();
        read.read_exact(&mut reply).await.unwrap();
        samples.push(sent.elapsed().as_secs_f64() * 1000.0);
        next += tick;
        tokio::time::sleep_until(next.into()).await;
    }
    samples
}

async fn pair(kind: Kind, pki: &Arc<PkiHandle>) -> (Conn, Duration, Option<quinn::Endpoint>) {
    let (ready, address) = oneshot::channel();
    let server = tokio::spawn(serve_one(
        kind,
        pki.clone(),
        "127.0.0.1:0".parse().unwrap(),
        ready,
    ));
    let (conn_host, took, endpoint) = dial(kind, address.await.unwrap(), pki).await;
    tokio::spawn(serve_streams(conn_host));
    (server.await.unwrap(), took, endpoint)
}

fn make_pki() -> Arc<PkiHandle> {
    // One certificate per transport; the server task builds its own config from the same bytes.
    Arc::new(PkiHandle {
        tcp: pki(b"http/1.1"),
        quic: pki(proto::ALPN),
    })
}

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let kind = match args.next().as_deref() {
        Some("tcp") => Kind::Tcp,
        Some("quic-cubic") => Kind::Quic(Congestion::Cubic),
        Some("quic-bbr") => Kind::Quic(Congestion::Bbr),
        _ => panic!(
            "usage: netem_bench <tcp|quic-cubic|quic-bbr> [establish|open|bulk|hol|light]..."
        ),
    };
    let scenarios: Vec<String> = args.collect();
    let run = |name: &str| scenarios.is_empty() || scenarios.iter().any(|s| s == name);
    let label = match kind {
        Kind::Tcp => "tcp-mux",
        Kind::Quic(c) => {
            if c == Congestion::Bbr {
                "quic-bbr"
            } else {
                "quic-cubic"
            }
        }
    };
    let report = |scenario: &str, value: serde_json::Value| {
        println!(
            "{}",
            serde_json::json!({ "transport": label, "scenario": scenario, "result": value })
        );
    };
    let pki = make_pki();
    let _ = &pki;

    if run("establish") {
        let mut millis = Vec::new();
        for _ in 0..15 {
            let (_conn, took, _endpoint) = pair(kind, &pki).await;
            millis.push(took.as_secs_f64() * 1000.0);
        }
        report("establish", summarize(millis));
    }
    if run("open") {
        let (mut conn, _, _endpoint) = pair(kind, &pki).await;
        let mut millis = Vec::new();
        for _ in 0..30 {
            let started = Instant::now();
            let (mut read, mut write) = start(&mut conn, Request::Echo).await;
            write.write_all(&[1u8; MESSAGE]).await.unwrap();
            let mut reply = [0u8; MESSAGE];
            read.read_exact(&mut reply).await.unwrap();
            millis.push(started.elapsed().as_secs_f64() * 1000.0);
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        report("open", summarize(millis));
    }
    if run("bulk") {
        let (mut conn, _, _endpoint) = pair(kind, &pki).await;
        let moved = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let started = Instant::now();
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let (mut read, write) = start(&mut conn, Request::Bulk(4 * MIB)).await;
            let moved = moved.clone();
            tasks.push(tokio::spawn(async move {
                let mut buffer = vec![0u8; 64 * 1024];
                while let Ok(read) = read.read(&mut buffer).await {
                    if read == 0 {
                        break;
                    }
                    moved.fetch_add(read as u64, std::sync::atomic::Ordering::Relaxed);
                }
                drop(write);
            }));
        }
        let finished =
            tokio::time::timeout(Duration::from_secs(60), futures::future::join_all(tasks))
                .await
                .is_ok();
        let seconds = started.elapsed().as_secs_f64();
        let total = moved.load(std::sync::atomic::Ordering::Relaxed);
        report(
            "bulk",
            serde_json::json!({ "bytes": total, "seconds": seconds, "complete": finished, "mbit": total as f64 * 8.0 / 1e6 / seconds }),
        );
    }
    if run("hol") {
        let (mut conn, _, _endpoint) = pair(kind, &pki).await;
        let until = Instant::now() + Duration::from_secs(15);
        let mut bulk = Vec::new();
        for _ in 0..4 {
            let (mut read, write) = start(&mut conn, Request::Endless).await;
            bulk.push(tokio::spawn(async move {
                let mut buffer = vec![0u8; 64 * 1024];
                let mut bytes = 0u64;
                while Instant::now() < until {
                    match tokio::time::timeout(Duration::from_millis(200), read.read(&mut buffer))
                        .await
                    {
                        Ok(Ok(0) | Err(_)) => break,
                        Ok(Ok(read)) => bytes += read as u64,
                        Err(_) => {}
                    }
                }
                drop(write);
                bytes
            }));
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        let (read, write) = start(&mut conn, Request::Echo).await;
        let samples = probe(read, write, Duration::from_millis(100), until).await;
        let mut moved = 0;
        for task in bulk {
            moved += task.await.unwrap();
        }
        let mut value = summarize(samples);
        value["bulkMbit"] = serde_json::json!(moved as f64 * 8.0 / 1e6 / 15.0);
        report("hol", value);
    }
    if run("light") {
        let (mut conn, _, _endpoint) = pair(kind, &pki).await;
        let until = Instant::now() + Duration::from_secs(15);
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let (read, write) = start(&mut conn, Request::Echo).await;
            tasks.push(tokio::spawn(probe(
                read,
                write,
                Duration::from_millis(100),
                until,
            )));
        }
        let mut all = Vec::new();
        for task in tasks {
            all.extend(task.await.unwrap());
        }
        report("light", summarize(all));
    }
    if run("migrate")
        && let Some(value) = migrate(kind, &pki).await
    {
        report("migrate", value);
    }
}

/// A probe stream runs while the host loses its network path. QUIC moves the connection to a new
/// local port. A TCP mux link cannot move, so the host dials again after the relay link's first
/// retry delay (one second) and the probe resumes on a new stream.
async fn migrate(kind: Kind, pki: &Arc<PkiHandle>) -> Option<serde_json::Value> {
    let (mut conn, _, endpoint) = pair(kind, pki).await;
    let (mut read, mut write) = start(&mut conn, Request::Echo).await;
    let mut worst = 0.0f64;
    let message = [7u8; MESSAGE];
    let mut reply = [0u8; MESSAGE];
    for round in 0..120 {
        if round == 50 {
            match &endpoint {
                Some(endpoint) => endpoint
                    .rebind(std::net::UdpSocket::bind("127.0.0.1:0").unwrap())
                    .unwrap(),
                None => {
                    drop((read, write));
                    drop(conn);
                    let stalled = Instant::now();
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    let (mut fresh, _, _) = pair(kind, pki).await;
                    let (mut new_read, mut new_write) = start(&mut fresh, Request::Echo).await;
                    new_write.write_all(&message).await.unwrap();
                    new_read.read_exact(&mut reply).await.unwrap();
                    return Some(
                        serde_json::json!({ "stallMs": stalled.elapsed().as_secs_f64() * 1000.0, "kind": "redial" }),
                    );
                }
            }
        }
        let sent = Instant::now();
        write.write_all(&message).await.unwrap();
        read.read_exact(&mut reply).await.unwrap();
        worst = worst.max(sent.elapsed().as_secs_f64() * 1000.0);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Some(serde_json::json!({ "stallMs": worst, "kind": "migrated" }))
}
