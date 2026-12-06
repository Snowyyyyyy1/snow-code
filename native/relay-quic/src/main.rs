//! `snw-relay-quic`: reads one JSON line of configuration from stdin, runs as the `host` or the
//! `relay` role, and exits when stdin closes. A parent that dies therefore never leaves it behind.
//! Later stdin lines are commands (`control`); the host role acts on `network-changed`.

#[cfg(unix)]
mod app {
    use std::{process::ExitCode, time::Duration};

    use snw_relay_quic::{
        config::Config,
        control::{self, Command},
        events::stdout_sink,
        host::{HostHandle, run_host},
        relay::{RelayHandle, run_relay},
    };
    use tokio::io::{AsyncBufReadExt, BufReader, stdin};

    enum Role {
        Relay(RelayHandle),
        Host(HostHandle),
    }

    pub async fn run() -> ExitCode {
        let mut input = BufReader::new(stdin());
        let mut line = String::new();
        if input.read_line(&mut line).await.unwrap_or(0) == 0 {
            eprintln!("snw-relay-quic: expected one JSON configuration line on stdin");
            return ExitCode::from(2);
        }
        let config: Config = match serde_json::from_str(&line) {
            Ok(config) => config,
            Err(error) => {
                eprintln!("snw-relay-quic: invalid configuration: {error}");
                return ExitCode::from(2);
            }
        };
        let events = stdout_sink();
        let role = match config {
            Config::Relay(relay) => match run_relay(relay, events).await {
                Ok(handle) => Role::Relay(handle),
                Err(error) => {
                    eprintln!("snw-relay-quic: relay failed to start: {error}");
                    return ExitCode::from(1);
                }
            },
            Config::Host(host) => Role::Host(run_host(host, events)),
        };

        let mut lines = input.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            match (control::parse(&line), &role) {
                (Some(Command::NetworkChanged), Role::Host(handle)) => {
                    if let Err(error) = handle.network_changed() {
                        eprintln!("snw-relay-quic: could not move to a new UDP socket: {error}");
                    }
                }
                (Some(Command::NetworkChanged), Role::Relay(_)) => {}
                (None, _) => eprintln!("snw-relay-quic: ignoring an unknown command"),
            }
        }
        let close = async {
            match role {
                Role::Relay(handle) => handle.close().await,
                Role::Host(handle) => handle.close().await,
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(1), close).await;
        ExitCode::SUCCESS
    }
}

#[cfg(unix)]
#[tokio::main]
async fn main() -> std::process::ExitCode {
    app::run().await
}

#[cfg(not(unix))]
fn main() -> std::process::ExitCode {
    eprintln!("snw-relay-quic runs on unix hosts only");
    std::process::ExitCode::from(2)
}
