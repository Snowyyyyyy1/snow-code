//! Host role: keeps one QUIC connection to the relay and hands each stream the relay opens to the
//! host process over a local unix socket.
//!
//! Dialing never blocks the TCP link: this process reports `connected` once the relay accepts
//! the secret, and the parent keeps using TCP until then. A failed dial backs off, so a network
//! that drops UDP costs a few packets every few minutes. A network change the parent reports ends
//! the backoff: the failures it counted happened on a network the host has left.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use quinn::{ConnectionError, Endpoint, VarInt};
use tokio::{
    net::{UnixStream, lookup_host},
    sync::{Notify, watch},
    task::JoinHandle,
    time::{sleep, timeout},
};

use crate::{
    config::{HOST_MAX_STREAMS, HostConfig},
    events::{Event, EventSink},
    pipe::pipe,
    proto::{self, HANDSHAKE_TIMEOUT, LINE_LIMIT, close},
    tls,
};

/// The wait between dials doubles from `HostConfig::retry_base_ms` up to this cap.
const BACKOFF_CAP: Duration = Duration::from_secs(300);
/// A connection that lasted this long was a working path, so the next dial starts over.
const STABLE_AFTER: Duration = Duration::from_secs(60);
const REDIAL_AFTER_STABLE: Duration = Duration::from_secs(1);

/// The wait before dial `attempt`, counting failures since the last good connection from 1.
pub fn backoff(base: Duration, attempt: u32) -> Duration {
    base.saturating_mul(1u32 << attempt.saturating_sub(1).min(8))
        .min(BACKOFF_CAP)
}

#[derive(Debug, PartialEq, Eq)]
pub enum DialError {
    Resolve,
    Timeout,
    Unreachable(String),
    Certificate,
    Unauthorized,
    Protocol(String),
}

impl DialError {
    fn reason(&self) -> String {
        match self {
            DialError::Resolve => "unresolved".into(),
            DialError::Timeout => "timeout".into(),
            DialError::Unreachable(detail) => format!("unreachable: {detail}"),
            DialError::Certificate => "certificate".into(),
            DialError::Unauthorized => "unauthorized".into(),
            DialError::Protocol(detail) => format!("protocol: {detail}"),
        }
    }
}

fn classify(error: &ConnectionError) -> DialError {
    match error {
        ConnectionError::ApplicationClosed(close)
            if close.error_code == VarInt::from_u32(proto::close::UNAUTHORIZED) =>
        {
            DialError::Unauthorized
        }
        // rustls certificate failures reach the peer as TLS alert 42..=51 in the crypto error range.
        ConnectionError::TransportError(error)
            if (0x12a..=0x133).contains(&u64::from(error.code)) =>
        {
            DialError::Certificate
        }
        ConnectionError::TimedOut => DialError::Timeout,
        other => DialError::Unreachable(other.to_string()),
    }
}

/// More than this many addresses for one name is unusual; the rest are never dialed.
const MAX_ADDRESSES: usize = 4;

/// A local address of the same family as `remote`: quinn refuses to reach an IPv6 address from an
/// IPv4 socket, and the reverse.
fn bind_address(remote: &SocketAddr) -> SocketAddr {
    match remote {
        SocketAddr::V4(_) => SocketAddr::from(([0, 0, 0, 0], 0)),
        SocketAddr::V6(_) => SocketAddr::from(([0u16; 8], 0)),
    }
}

async fn resolve(relay: &str) -> Result<Vec<SocketAddr>, DialError> {
    let addresses: Vec<SocketAddr> = lookup_host(relay)
        .await
        .map_err(|_| DialError::Resolve)?
        .take(MAX_ADDRESSES)
        .collect();
    if addresses.is_empty() {
        return Err(DialError::Resolve);
    }
    Ok(addresses)
}

/// Dials each address in turn, from a socket of its own family, until one authenticates. A name
/// can resolve to IPv6 before IPv4 while only one of them reaches the relay. A refused secret or
/// certificate ends the search, because every address of the name would say the same.
pub async fn connect_any(
    config: &HostConfig,
    client: &quinn::ClientConfig,
    addresses: &[SocketAddr],
    endpoint_slot: &Mutex<Option<Endpoint>>,
) -> Result<(Endpoint, quinn::Connection), DialError> {
    let mut last = DialError::Resolve;
    for address in addresses {
        let mut endpoint = match Endpoint::client(bind_address(address)) {
            Ok(endpoint) => endpoint,
            Err(error) => {
                last = DialError::Unreachable(error.to_string());
                continue;
            }
        };
        endpoint.set_default_client_config(client.clone());
        *endpoint_slot.lock().unwrap() = Some(endpoint.clone());
        match connect_and_authenticate(config, &endpoint, *address).await {
            Ok(connection) => return Ok((endpoint, connection)),
            Err(error @ (DialError::Unauthorized | DialError::Certificate)) => return Err(error),
            Err(error) => last = error,
        }
    }
    Err(last)
}

async fn connect_and_authenticate(
    config: &HostConfig,
    endpoint: &Endpoint,
    address: SocketAddr,
) -> Result<quinn::Connection, DialError> {
    let connecting = endpoint
        .connect(address, &config.server_name)
        .map_err(|error| DialError::Protocol(error.to_string()))?;
    let dial = Duration::from_millis(config.dial_timeout_ms);
    let connection = match timeout(dial, connecting).await {
        Err(_) => return Err(DialError::Timeout),
        Ok(Err(error)) => return Err(classify(&error)),
        Ok(Ok(connection)) => connection,
    };
    let handshake = async {
        let (mut send, mut recv) = connection
            .open_bi()
            .await
            .map_err(|error| classify(&error))?;
        send.write_all(proto::auth_line(&config.secret).as_bytes())
            .await
            .map_err(|error| DialError::Protocol(error.to_string()))?;
        send.finish()
            .map_err(|error| DialError::Protocol(error.to_string()))?;
        match proto::read_line(&mut recv, LINE_LIMIT).await {
            Ok(reply) if reply == "ok" => Ok(()),
            Ok(reply) if reply.starts_with("error unauthorized") => Err(DialError::Unauthorized),
            Ok(reply) => Err(DialError::Protocol(reply)),
            // The relay closes the connection with a code on rejection, which beats the stream data.
            Err(_) => match connection.close_reason() {
                Some(reason) => Err(classify(&reason)),
                None => Err(DialError::Protocol("no reply".into())),
            },
        }
    };
    match timeout(dial.max(HANDSHAKE_TIMEOUT), handshake).await {
        Ok(Ok(())) => Ok(connection),
        Ok(Err(error)) => {
            connection.close(VarInt::from_u32(close::SHUTDOWN), b"dial failed");
            Err(error)
        }
        Err(_) => {
            connection.close(VarInt::from_u32(close::SHUTDOWN), b"dial timed out");
            Err(DialError::Timeout)
        }
    }
}

pub struct HostHandle {
    endpoint: Arc<Mutex<Option<Endpoint>>>,
    stop: Arc<Notify>,
    /// Counts network changes; the dial loop watches it.
    network: watch::Sender<u64>,
    task: JoinHandle<()>,
}

impl HostHandle {
    /// The parent saw the network change or the machine wake. Moves a live connection to a fresh
    /// UDP socket, so QUIC migrates it to the new path. A dial loop that waits redials at once,
    /// and one that is dialing redials without a wait when this dial fails. Either way its
    /// failure count starts over. The error is the rebind's; the redial happens regardless.
    pub fn network_changed(&self) -> std::io::Result<()> {
        self.network
            .send_modify(|changes| *changes = changes.wrapping_add(1));
        self.rebind()
    }

    /// Moves the connection to a new local UDP port, as a NAT rebinding or a network change would.
    pub fn rebind(&self) -> std::io::Result<()> {
        let family = self
            .endpoint
            .lock()
            .unwrap()
            .as_ref()
            .map(Endpoint::local_addr)
            .transpose()?
            .map_or_else(
                || bind_address(&SocketAddr::from(([0, 0, 0, 0], 0))),
                |local| bind_address(&local),
            );
        self.rebind_to(family)
    }

    /// Like `rebind`, from a chosen local address. A host that changes network also changes its
    /// source IP, which is the harder case for the relay to accept.
    pub fn rebind_to(&self, local: SocketAddr) -> std::io::Result<()> {
        let socket = std::net::UdpSocket::bind(local)?;
        match self.endpoint.lock().unwrap().as_ref() {
            Some(endpoint) => endpoint.rebind(socket),
            None => Ok(()),
        }
    }

    pub async fn close(self) {
        self.stop.notify_one();
        let _ = timeout(Duration::from_secs(1), self.task).await;
    }
}

pub fn run_host(config: HostConfig, events: EventSink) -> HostHandle {
    let endpoint_slot = Arc::new(Mutex::new(None));
    let stop = Arc::new(Notify::new());
    let (network, network_changes) = watch::channel(0);
    let task = tokio::spawn(dial_loop(
        config,
        events,
        endpoint_slot.clone(),
        stop.clone(),
        network_changes,
    ));
    HostHandle {
        endpoint: endpoint_slot,
        stop,
        network,
        task,
    }
}

async fn dial_loop(
    config: HostConfig,
    events: EventSink,
    endpoint_slot: Arc<Mutex<Option<Endpoint>>>,
    stop: Arc<Notify>,
    mut network_changes: watch::Receiver<u64>,
) {
    let config = Arc::new(config);
    let client = match tls::client_config(&config.ca_files, &config.tuning, HOST_MAX_STREAMS) {
        Ok(client) => client,
        Err(error) => {
            events(Event::DialFailed {
                reason: format!("tls: {error}"),
                retry_in_ms: 0,
            });
            return;
        }
    };
    let retry_base = Duration::from_millis(config.retry_base_ms);
    let mut failures = 0u32;
    loop {
        // Changes before this point are behind us: this session already runs on the new network.
        network_changes.borrow_and_update();
        events(Event::Dialing {
            attempt: failures + 1,
        });
        let outcome = dial_session(&config, &client, &events, &endpoint_slot, &stop).await;
        let Some(outcome) = outcome else { return };
        let changed_meanwhile = network_changes.has_changed().unwrap_or(false);
        let wait = match outcome {
            Ended::Dial(error) => {
                failures = failures.saturating_add(1);
                let wait = if error == DialError::Unauthorized {
                    BACKOFF_CAP
                } else if changed_meanwhile {
                    failures = 0;
                    Duration::ZERO
                } else {
                    backoff(retry_base, failures)
                };
                events(Event::DialFailed {
                    reason: error.reason(),
                    retry_in_ms: wait.as_millis() as u64,
                });
                wait
            }
            Ended::Connected { lasted, reason } => {
                events(Event::Disconnected { reason });
                if changed_meanwhile {
                    failures = 0;
                    Duration::ZERO
                } else if lasted >= STABLE_AFTER {
                    failures = 0;
                    REDIAL_AFTER_STABLE
                } else {
                    failures = failures.saturating_add(1);
                    backoff(retry_base, failures)
                }
            }
        };
        tokio::select! {
            () = sleep(wait) => {}
            Ok(()) = network_changes.changed() => failures = 0,
            () = stop.notified() => return,
        }
    }
}

enum Ended {
    Dial(DialError),
    Connected { lasted: Duration, reason: String },
}

/// One dial and, if it succeeds, the whole life of the connection. `None` means stop.
async fn dial_session(
    config: &Arc<HostConfig>,
    client: &quinn::ClientConfig,
    events: &EventSink,
    endpoint_slot: &Arc<Mutex<Option<Endpoint>>>,
    stop: &Arc<Notify>,
) -> Option<Ended> {
    let addresses = match resolve(&config.relay).await {
        Ok(addresses) => addresses,
        Err(error) => return Some(Ended::Dial(error)),
    };
    let dialed = tokio::select! {
        result = connect_any(config, client, &addresses, endpoint_slot) => result,
        () = stop.notified() => {
            if let Some(endpoint) = endpoint_slot.lock().unwrap().take() {
                endpoint.close(VarInt::from_u32(close::SHUTDOWN), b"shutdown");
            }
            return None;
        }
    };
    let (endpoint, connection) = match dialed {
        Ok(pair) => pair,
        Err(error) => return Some(Ended::Dial(error)),
    };
    events(Event::Connected {
        rtt_ms: connection.rtt().as_millis() as u64,
        congestion: config.tuning.congestion.name().to_string(),
    });
    let started = Instant::now();
    let accept = async {
        loop {
            match connection.accept_bi().await {
                Ok((send, recv)) => {
                    tokio::spawn(serve_stream(config.clone(), send, recv));
                }
                Err(error) => return error,
            }
        }
    };
    tokio::select! {
        error = accept => Some(Ended::Connected { lasted: started.elapsed(), reason: error.to_string() }),
        () = stop.notified() => {
            connection.close(VarInt::from_u32(close::SHUTDOWN), b"shutdown");
            let _ = timeout(Duration::from_millis(200), endpoint.wait_idle()).await;
            None
        }
    }
}

/// Connects a stream from the relay to the host process, or refuses it when that process is gone.
async fn serve_stream(
    config: Arc<HostConfig>,
    mut send: quinn::SendStream,
    mut recv: quinn::RecvStream,
) {
    match UnixStream::connect(&config.socket).await {
        Ok(mut local) => {
            pipe(&mut local, send, recv).await;
        }
        Err(_) => {
            let _ = send.reset(VarInt::from_u32(proto::STREAM_ABORTED));
            let _ = recv.stop(VarInt::from_u32(proto::STREAM_ABORTED));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_and_caps() {
        assert_eq!(backoff(Duration::from_secs(5), 1), Duration::from_secs(5));
        assert_eq!(backoff(Duration::from_secs(5), 2), Duration::from_secs(10));
        assert_eq!(backoff(Duration::from_secs(5), 3), Duration::from_secs(20));
        assert_eq!(backoff(Duration::from_secs(5), 7), Duration::from_secs(300));
        assert_eq!(
            backoff(Duration::from_secs(5), 40),
            Duration::from_secs(300)
        );
    }
}
