//! `t3-iroh`: the desktop and server sidecar. Reads one JSON config line on stdin, writes JSON
//! event lines on stdout, and exits when stdin closes so it never outlives its parent.

use std::{net::SocketAddr, path::PathBuf};

use serde::Deserialize;
use t3_iroh::{
    ALPN, ClientOptions, Event, NetworkOptions, RelaySpec, Result, Upstream, bind,
    load_or_create_secret_key, serve_host, start_client,
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Config {
    Host {
        secret_key_file: PathBuf,
        socket_path: PathBuf,
        relays: Vec<RelaySpec>,
        #[serde(default)]
        proxy_url: Option<String>,
    },
    Connect {
        node_id: String,
        relays: Vec<RelaySpec>,
        #[serde(default)]
        direct_addrs: Vec<SocketAddr>,
        #[serde(default)]
        proxy_url: Option<String>,
        #[serde(default = "default_listen")]
        listen: SocketAddr,
    },
}

fn default_listen() -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], 0))
}

#[tokio::main]
async fn main() {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let (events, mut received) = tokio::sync::mpsc::unbounded_channel::<Event>();
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(event) = received.recv().await {
            let mut line = serde_json::to_vec(&event).expect("events serialize");
            line.push(b'\n');
            if stdout.write_all(&line).await.is_err() || stdout.flush().await.is_err() {
                return;
            }
        }
    });
    let started = match lines.next_line().await {
        Ok(Some(line)) => start(&line, events).await,
        Ok(None) => return,
        Err(error) => Err(error.into()),
    };
    if let Err(error) = started {
        let message = serde_json::json!({ "type": "error", "message": error.to_string() });
        println!("{message}");
        std::process::exit(1);
    }
    // The parent closes stdin to stop the sidecar, and a dead parent closes it too.
    while let Ok(Some(_)) = lines.next_line().await {}
    writer.abort();
}

async fn start(line: &str, events: tokio::sync::mpsc::UnboundedSender<Event>) -> Result<()> {
    match serde_json::from_str::<Config>(line)? {
        Config::Host {
            secret_key_file,
            socket_path,
            relays,
            proxy_url,
        } => {
            let secret_key = load_or_create_secret_key(&secret_key_file)?;
            let network = NetworkOptions { relays, proxy_url };
            let endpoint = bind(secret_key, &network, vec![ALPN.to_vec()]).await?;
            tokio::spawn(serve_host(endpoint, Upstream(socket_path), events));
        }
        Config::Connect {
            node_id,
            relays,
            direct_addrs,
            proxy_url,
            listen,
        } => {
            start_client(
                ClientOptions {
                    node_id: node_id.parse()?,
                    direct_addrs,
                    network: NetworkOptions { relays, proxy_url },
                    listen,
                },
                events,
            )
            .await?;
        }
    }
    Ok(())
}
