//! A relay and a host in one process, wired through real UDP and unix sockets, plus a UDP proxy
//! that can drop packets. Nothing here is mocked: the sidecar code under test is the same code
//! the binary runs.

#![allow(dead_code)]

use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::Duration,
};

use snw_relay_quic::{
    config::{HostConfig, HostEntry, RelayConfig, Tuning},
    events::{Event, EventSink},
    host::{HostHandle, run_host},
    proto,
    relay::{RelayHandle, run_relay},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UdpSocket, UnixListener, UnixStream},
    sync::mpsc,
    time::timeout,
};

pub const HOST_NAME: &str = "mini.relay.test";
pub const SECRET: &str = "test-secret-value";

pub fn hex(bytes: &[u8; 32]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub struct Events(pub mpsc::UnboundedReceiver<Event>);

impl Events {
    /// Waits for the first event the predicate accepts, skipping the others.
    pub async fn wait(&mut self, within: Duration, accept: impl Fn(&Event) -> bool) -> Event {
        timeout(within, async {
            loop {
                let event = self.0.recv().await.expect("event channel closed");
                if accept(&event) {
                    return event;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no matching event within {within:?}"))
    }
}

pub fn sink() -> (EventSink, Events) {
    let (sender, receiver) = mpsc::unbounded_channel();
    (
        Arc::new(move |event| drop(sender.send(event))),
        Events(receiver),
    )
}

pub struct Certificate {
    pub cert_file: PathBuf,
    pub cert_pem: String,
    pub key_pem: String,
}

pub fn write_certificate(dir: &Path) -> Certificate {
    let certified = rcgen::generate_simple_self_signed(vec!["relay.test".to_string()]).unwrap();
    let cert_file = dir.join("relay.crt");
    let (cert_pem, key_pem) = (certified.cert.pem(), certified.key_pair.serialize_pem());
    std::fs::write(&cert_file, &cert_pem).unwrap();
    Certificate {
        cert_file,
        cert_pem,
        key_pem,
    }
}

pub fn fast_tuning() -> Tuning {
    Tuning {
        keep_alive_ms: 200,
        idle_timeout_ms: 1_200,
        ..Tuning::default()
    }
}

pub struct Relay {
    pub handle: RelayHandle,
    pub socket: PathBuf,
    pub events: Events,
    pub cert: Certificate,
}

pub async fn start_relay(dir: &Path, tuning: Tuning) -> Relay {
    let cert = write_certificate(dir);
    let socket = dir.join("relay.sock");
    let (events_sink, events) = sink();
    let handle = run_relay(
        RelayConfig {
            listen: "127.0.0.1:0".parse().unwrap(),
            cert_pem: cert.cert_pem.clone(),
            key_pem: cert.key_pem.clone(),
            hosts: vec![HostEntry {
                name: HOST_NAME.into(),
                secret_sha256: hex(&proto::sha256(SECRET)),
            }],
            socket: socket.clone(),
            tuning,
        },
        events_sink,
    )
    .await
    .unwrap();
    Relay {
        handle,
        socket,
        events,
        cert,
    }
}

pub fn host_config(
    relay_addr: SocketAddr,
    ca_file: &Path,
    socket: &Path,
    secret: &str,
    tuning: Tuning,
) -> HostConfig {
    HostConfig {
        relay: relay_addr.to_string(),
        server_name: "relay.test".into(),
        secret: secret.into(),
        socket: socket.to_path_buf(),
        ca_files: vec![ca_file.to_path_buf()],
        dial_timeout_ms: 1_000,
        retry_base_ms: 150,
        tuning,
    }
}

pub struct Host {
    pub handle: HostHandle,
    pub events: Events,
}

pub fn start_host(config: HostConfig) -> Host {
    let (events_sink, events) = sink();
    Host {
        handle: run_host(config, events_sink),
        events,
    }
}

/// What the host process does with a stream: echo it, after tagging the first reply with `tag`.
pub fn serve_echo(socket: &Path, tag: &'static str) -> tokio::task::JoinHandle<()> {
    let listener = UnixListener::bind(socket).unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                if !tag.is_empty() {
                    let _ = stream.write_all(tag.as_bytes()).await;
                }
                let (mut read, mut write) = stream.split();
                let _ = tokio::io::copy(&mut read, &mut write).await;
                let _ = write.shutdown().await;
            });
        }
    })
}

/// What the relay process does for one client: ask the sidecar for a stream toward `host`.
pub async fn open_stream(relay_socket: &Path, host: &str) -> Option<UnixStream> {
    let mut stream = UnixStream::connect(relay_socket).await.ok()?;
    stream
        .write_all(format!("open {host}\n").as_bytes())
        .await
        .ok()?;
    let reply = proto::read_line(&mut stream, 16).await.ok()?;
    (reply == "ok").then_some(stream)
}

pub async fn read_exact_within(
    stream: &mut UnixStream,
    length: usize,
    within: Duration,
) -> Vec<u8> {
    let mut buffer = vec![0u8; length];
    timeout(within, stream.read_exact(&mut buffer))
        .await
        .expect("read timed out")
        .expect("read failed");
    buffer
}

/// Forwards UDP between one host and the relay, dropping packets on demand.
pub struct UdpProxy {
    pub addr: SocketAddr,
    pub blocked: Arc<AtomicBool>,
    pub loss_permille: Arc<AtomicU32>,
}

pub async fn udp_proxy(relay: SocketAddr) -> UdpProxy {
    let front = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    let back = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    back.connect(relay).await.unwrap();
    let addr = front.local_addr().unwrap();
    let blocked = Arc::new(AtomicBool::new(false));
    let loss_permille = Arc::new(AtomicU32::new(0));
    let peer = Arc::new(std::sync::Mutex::new(None::<SocketAddr>));
    let mut state = 0x2545_f491_u32;
    let mut drops = {
        let loss = loss_permille.clone();
        let blocked = blocked.clone();
        move || {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            blocked.load(Ordering::Relaxed) || state % 1000 < loss.load(Ordering::Relaxed)
        }
    };
    tokio::spawn({
        let (front, back, peer) = (front.clone(), back.clone(), peer.clone());
        async move {
            let mut buffer = vec![0u8; 65_536];
            loop {
                let Ok((length, from)) = front.recv_from(&mut buffer).await else {
                    return;
                };
                *peer.lock().unwrap() = Some(from);
                if !drops() {
                    let _ = back.send(&buffer[..length]).await;
                }
            }
        }
    });
    let mut state = 0x9e37_79b9_u32;
    let mut drops_back = {
        let loss = loss_permille.clone();
        let blocked = blocked.clone();
        move || {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            blocked.load(Ordering::Relaxed) || state % 1000 < loss.load(Ordering::Relaxed)
        }
    };
    tokio::spawn(async move {
        let mut buffer = vec![0u8; 65_536];
        loop {
            let Ok(length) = back.recv(&mut buffer).await else {
                return;
            };
            let target = *peer.lock().unwrap();
            if let (Some(target), false) = (target, drops_back()) {
                let _ = front.send_to(&buffer[..length], target).await;
            }
        }
    });
    UdpProxy {
        addr,
        blocked,
        loss_permille,
    }
}

pub fn is_connected(event: &Event) -> bool {
    matches!(event, Event::Connected { .. })
}
