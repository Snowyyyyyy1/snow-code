//! The JSON configuration a parent writes to stdin, and the transport tuning both roles share.

use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use quinn::{IdleTimeout, TransportConfig, VarInt, congestion};
use serde::Deserialize;

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Congestion {
    Cubic,
    Bbr,
    Newreno,
}

impl Congestion {
    pub fn name(self) -> &'static str {
        match self {
            Congestion::Cubic => "cubic",
            Congestion::Bbr => "bbr",
            Congestion::Newreno => "newreno",
        }
    }
}

/// Settings that shape the QUIC connection. Defaults come from the measurements in
/// docs/internals/05_remote.md.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Tuning {
    pub congestion: Congestion,
    /// Each side pings this often, which also holds NAT bindings open.
    pub keep_alive_ms: u64,
    /// A connection that hears nothing for this long is dead. It bounds how long clients can be
    /// routed to a path that silently stopped working.
    pub idle_timeout_ms: u64,
}

impl Default for Tuning {
    fn default() -> Self {
        Self {
            congestion: Congestion::Bbr,
            keep_alive_ms: 2_000,
            idle_timeout_ms: 8_000,
        }
    }
}

/// Streams the relay may have open toward one host at once; the mux transport allows the same.
pub const HOST_MAX_STREAMS: u32 = 256;
/// The host opens only its authentication stream.
pub const RELAY_MAX_STREAMS: u32 = 2;

const STREAM_WINDOW: u32 = 4 * 1024 * 1024;
const CONNECTION_WINDOW: u32 = 16 * 1024 * 1024;

impl Tuning {
    /// How long a connection may stay silent before the relay stops opening streams on it. A
    /// keep-alive every `keep_alive_ms` is sampled every 100 ms, and a loaded host or one packet
    /// lost in a row must not read as dead, so the threshold is 2.5 intervals.
    pub fn stale_after(&self) -> Duration {
        Duration::from_millis(self.keep_alive_ms * 5 / 2)
    }

    /// `max_streams` bounds the streams the *peer* may open toward this side.
    pub fn transport(&self, max_streams: u32) -> Arc<TransportConfig> {
        let mut transport = TransportConfig::default();
        transport
            .max_concurrent_bidi_streams(VarInt::from_u32(max_streams))
            .max_concurrent_uni_streams(VarInt::from_u32(0))
            .datagram_receive_buffer_size(None)
            .stream_receive_window(VarInt::from_u32(STREAM_WINDOW))
            .receive_window(VarInt::from_u32(CONNECTION_WINDOW))
            .send_window(u64::from(CONNECTION_WINDOW))
            .keep_alive_interval(Some(Duration::from_millis(self.keep_alive_ms)))
            .max_idle_timeout(
                IdleTimeout::try_from(Duration::from_millis(self.idle_timeout_ms)).ok(),
            );
        match self.congestion {
            Congestion::Cubic => transport
                .congestion_controller_factory(Arc::new(congestion::CubicConfig::default())),
            Congestion::Bbr => {
                transport.congestion_controller_factory(Arc::new(congestion::BbrConfig::default()))
            }
            Congestion::Newreno => transport
                .congestion_controller_factory(Arc::new(congestion::NewRenoConfig::default())),
        };
        Arc::new(transport)
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostEntry {
    pub name: String,
    /// Lowercase hex SHA-256 of the host's secret.
    pub secret_sha256: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayConfig {
    pub listen: SocketAddr,
    /// PEM text of the relay certificate chain and its private key. The parent passes the text,
    /// so no key file path crosses the process boundary.
    pub cert_pem: String,
    pub key_pem: String,
    pub hosts: Vec<HostEntry>,
    /// Unix socket where the relay process asks for a stream to a host.
    pub socket: PathBuf,
    #[serde(default)]
    pub tuning: Tuning,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostConfig {
    /// `host:port` the relay's UDP endpoint answers on.
    pub relay: String,
    /// Name the relay's certificate must carry.
    pub server_name: String,
    pub secret: String,
    /// Unix socket of the host process. Each stream from the relay becomes one connection to it.
    pub socket: PathBuf,
    /// PEM files trusted beside the system roots, for a relay behind a private CA.
    #[serde(default)]
    pub ca_files: Vec<PathBuf>,
    #[serde(default = "default_dial_timeout_ms")]
    pub dial_timeout_ms: u64,
    /// Wait after the first failed dial; later waits double up to five minutes.
    #[serde(default = "default_retry_base_ms")]
    pub retry_base_ms: u64,
    #[serde(default)]
    pub tuning: Tuning,
}

fn default_dial_timeout_ms() -> u64 {
    2_000
}

fn default_retry_base_ms() -> u64 {
    5_000
}

#[derive(Debug, Deserialize)]
#[serde(tag = "role", rename_all = "lowercase")]
pub enum Config {
    Relay(RelayConfig),
    Host(HostConfig),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_config_defaults_fill_in() {
        let config: Config = serde_json::from_str(
            r#"{"role":"host","relay":"relay.example.com:443","serverName":"relay.example.com","secret":"s","socket":"/tmp/x.sock"}"#,
        )
        .unwrap();
        let Config::Host(host) = config else {
            panic!("expected a host config")
        };
        assert_eq!(host.dial_timeout_ms, 2_000);
        assert_eq!(host.tuning.congestion, Congestion::Bbr);
        assert_eq!(host.tuning.keep_alive_ms, 2_000);
    }

    #[test]
    fn relay_config_reads_tuning_overrides() {
        let config: Config = serde_json::from_str(
            r#"{"role":"relay","listen":"0.0.0.0:443","certPem":"a","keyPem":"b","hosts":[],"socket":"/tmp/r.sock","tuning":{"congestion":"bbr"}}"#,
        )
        .unwrap();
        let Config::Relay(relay) = config else {
            panic!("expected a relay config")
        };
        assert_eq!(relay.tuning.congestion, Congestion::Bbr);
        assert_eq!(relay.tuning.idle_timeout_ms, 8_000);
    }

    #[test]
    fn relay_config_reads_what_the_node_relay_sends() {
        // Shared with infra/vps-relay/src/quicSidecar.test.ts, which builds the same JSON in Node.
        let config: Config =
            serde_json::from_str(include_str!("../tests/fixtures/relay-config.json")).unwrap();
        let Config::Relay(relay) = config else {
            panic!("expected a relay config")
        };
        assert_eq!(relay.listen, "0.0.0.0:443".parse().unwrap());
        assert_eq!(relay.hosts.len(), 1);
        assert_eq!(relay.hosts[0].name, "mini.example.com");
        assert_eq!(relay.hosts[0].secret_sha256.len(), 64);
        assert_eq!(relay.socket, PathBuf::from("/run/relay.sock"));
        assert_eq!(relay.tuning.congestion, Congestion::Bbr);
    }

    #[test]
    fn host_config_reads_what_the_node_host_sends() {
        // Shared with apps/server/src/vpsRelay/relayQuic.test.ts.
        let config: Config =
            serde_json::from_str(include_str!("../tests/fixtures/host-config.json")).unwrap();
        let Config::Host(host) = config else {
            panic!("expected a host config")
        };
        assert_eq!(host.relay, "relay.example.com:443");
        assert_eq!(host.server_name, "relay.example.com");
        assert_eq!(host.secret, "s3cret");
        assert_eq!(host.socket, PathBuf::from("/run/host.sock"));
        assert_eq!(host.ca_files, vec![PathBuf::from("/run/relay-ca.pem")]);
        assert_eq!(host.retry_base_ms, 5_000);
    }

    #[test]
    fn a_silent_connection_is_stale_after_two_and_a_half_keep_alives() {
        let tuning = Tuning::default();
        assert_eq!(tuning.stale_after(), Duration::from_millis(5_000));
        assert!(tuning.stale_after().as_millis() * 2 >= u128::from(tuning.keep_alive_ms) * 5);
        // The idle timeout must outlast the stale threshold, or the connection closes first.
        assert!(tuning.stale_after() < Duration::from_millis(tuning.idle_timeout_ms));
    }
}
