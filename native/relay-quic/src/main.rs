//! `snw-relay-quic`: reads one JSON line of configuration from stdin, runs as the `host` or the
//! `relay` role, and exits when stdin closes. A parent that dies therefore never leaves it behind.

#[cfg(unix)]
mod app {
    use std::{process::ExitCode, time::Duration};

    use snw_relay_quic::{config::Config, events::stdout_sink, host::run_host, relay::run_relay};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader, stdin};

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
        let closer: Box<
            dyn FnOnce() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send,
        > = match config {
            Config::Relay(relay) => match run_relay(relay, events).await {
                Ok(handle) => Box::new(move || Box::pin(handle.close())),
                Err(error) => {
                    eprintln!("snw-relay-quic: relay failed to start: {error}");
                    return ExitCode::from(1);
                }
            },
            Config::Host(host) => {
                let handle = run_host(host, events);
                Box::new(move || Box::pin(handle.close()))
            }
        };

        let mut sink = Vec::new();
        let _ = input.read_to_end(&mut sink).await;
        let _ = tokio::time::timeout(Duration::from_secs(1), closer()).await;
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
