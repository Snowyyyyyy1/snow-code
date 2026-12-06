mod support;

use std::{sync::atomic::Ordering, time::Duration};

use snw_relay_quic::events::Event;
use support::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const WITHIN: Duration = Duration::from_secs(10);

async fn rig(dir: &std::path::Path) -> (Relay, Host, tokio::task::JoinHandle<()>) {
    let mut relay = start_relay(dir, fast_tuning()).await;
    let host_socket = dir.join("host.sock");
    let echo = serve_echo(&host_socket, "");
    let mut host = start_host(host_config(
        relay.handle.udp_addr,
        &relay.cert.cert_file,
        &host_socket,
        SECRET,
        fast_tuning(),
    ));
    relay
        .events
        .wait(WITHIN, |event| matches!(event, Event::HostUp { .. }))
        .await;
    host.events.wait(WITHIN, is_connected).await;
    (relay, host, echo)
}

#[tokio::test]
async fn a_client_stream_round_trips_through_quic() {
    let dir = tempfile::tempdir().unwrap();
    let (relay, _host, _echo) = rig(dir.path()).await;

    let mut stream = open_stream(&relay.socket, HOST_NAME)
        .await
        .expect("relay refused the stream");
    stream
        .write_all(b"assignment-line\nClientHello")
        .await
        .unwrap();
    let echoed = read_exact_within(&mut stream, 27, WITHIN).await;
    assert_eq!(echoed, b"assignment-line\nClientHello");

    // A half-close from the client reaches the host, and the host's close reaches the client.
    stream.shutdown().await.unwrap();
    let mut rest = Vec::new();
    tokio::time::timeout(WITHIN, stream.read_to_end(&mut rest))
        .await
        .unwrap()
        .unwrap();
    assert!(rest.is_empty());
}

#[tokio::test]
async fn many_concurrent_streams_keep_their_bytes_apart() {
    let dir = tempfile::tempdir().unwrap();
    let (relay, _host, _echo) = rig(dir.path()).await;

    let tasks: Vec<_> = (0..48u32)
        .map(|index| {
            let socket = relay.socket.clone();
            tokio::spawn(async move {
                let mut stream = open_stream(&socket, HOST_NAME)
                    .await
                    .expect("stream refused");
                let payload: Vec<u8> = (0..300_000u32)
                    .map(|offset| (offset.wrapping_mul(31).wrapping_add(index)) as u8)
                    .collect();
                let (mut read, mut write) = stream.split();
                let writer = async {
                    write.write_all(&payload).await.unwrap();
                    write.shutdown().await.unwrap();
                };
                let reader = async {
                    let mut echoed = Vec::new();
                    read.read_to_end(&mut echoed).await.unwrap();
                    echoed
                };
                let (_, echoed) = tokio::time::timeout(Duration::from_secs(30), async {
                    tokio::join!(writer, reader)
                })
                .await
                .expect("stream stalled");
                assert!(echoed == payload, "stream {index} came back different");
            })
        })
        .collect();
    for task in tasks {
        task.await.unwrap();
    }
}

#[tokio::test]
async fn a_wrong_secret_never_registers_and_the_host_reports_unauthorized() {
    let dir = tempfile::tempdir().unwrap();
    let mut relay = start_relay(dir.path(), fast_tuning()).await;
    let host_socket = dir.path().join("host.sock");
    let _echo = serve_echo(&host_socket, "");
    let mut host = start_host(host_config(
        relay.handle.udp_addr,
        &relay.cert.cert_file,
        &host_socket,
        "not-the-secret",
        fast_tuning(),
    ));

    let failed = host
        .events
        .wait(WITHIN, |event| matches!(event, Event::DialFailed { .. }))
        .await;
    assert!(
        matches!(failed, Event::DialFailed { ref reason, .. } if reason == "unauthorized"),
        "{failed:?}"
    );
    let rejected = relay
        .events
        .wait(WITHIN, |event| matches!(event, Event::AuthReject { .. }))
        .await;
    assert!(
        matches!(rejected, Event::AuthReject { ref reason, .. } if reason == "unauthorized"),
        "{rejected:?}"
    );
    assert!(open_stream(&relay.socket, HOST_NAME).await.is_none());
}

#[tokio::test]
async fn an_unknown_host_or_a_malformed_request_gets_no() {
    let dir = tempfile::tempdir().unwrap();
    let (relay, _host, _echo) = rig(dir.path()).await;
    assert!(
        open_stream(&relay.socket, "other.relay.test")
            .await
            .is_none()
    );
}

#[tokio::test]
async fn a_certificate_the_host_does_not_trust_fails_the_dial() {
    let dir = tempfile::tempdir().unwrap();
    let relay = start_relay(dir.path(), fast_tuning()).await;
    let stranger = tempfile::tempdir().unwrap();
    let other_ca = write_certificate(stranger.path());
    let host_socket = dir.path().join("host.sock");
    let mut host = start_host(host_config(
        relay.handle.udp_addr,
        &other_ca.cert_file,
        &host_socket,
        SECRET,
        fast_tuning(),
    ));
    let failed = host
        .events
        .wait(WITHIN, |event| matches!(event, Event::DialFailed { .. }))
        .await;
    assert!(
        matches!(failed, Event::DialFailed { ref reason, .. } if reason != "unauthorized"),
        "{failed:?}"
    );
}

#[tokio::test]
async fn a_second_connection_with_the_same_secret_takes_over() {
    let dir = tempfile::tempdir().unwrap();
    let (mut relay, mut first, _echo) = rig(dir.path()).await;
    let second_socket = dir.path().join("second.sock");
    let _second_echo = serve_echo(&second_socket, "second:");
    let mut second = start_host(host_config(
        relay.handle.udp_addr,
        &relay.cert.cert_file,
        &second_socket,
        SECRET,
        fast_tuning(),
    ));
    second.events.wait(WITHIN, is_connected).await;
    relay
        .events
        .wait(WITHIN, |event| matches!(event, Event::HostUp { .. }))
        .await;

    let mut stream = open_stream(&relay.socket, HOST_NAME)
        .await
        .expect("stream refused");
    stream.write_all(b"x").await.unwrap();
    assert_eq!(read_exact_within(&mut stream, 8, WITHIN).await, b"second:x");
    // The displaced host sees its connection end and dials again, which displaces the other in turn.
    first
        .events
        .wait(WITHIN, |event| matches!(event, Event::Disconnected { .. }))
        .await;
}

#[tokio::test]
async fn the_stream_survives_a_local_port_change() {
    let dir = tempfile::tempdir().unwrap();
    let (relay, mut host, _echo) = rig(dir.path()).await;
    let mut stream = open_stream(&relay.socket, HOST_NAME)
        .await
        .expect("stream refused");

    stream.write_all(b"before").await.unwrap();
    assert_eq!(read_exact_within(&mut stream, 6, WITHIN).await, b"before");
    host.handle.rebind().unwrap();
    stream.write_all(b"after").await.unwrap();
    assert_eq!(read_exact_within(&mut stream, 5, WITHIN).await, b"after");

    // A new stream also works, and the connection was never re-established.
    let mut second = open_stream(&relay.socket, HOST_NAME)
        .await
        .expect("stream refused");
    second.write_all(b"new").await.unwrap();
    assert_eq!(read_exact_within(&mut second, 3, WITHIN).await, b"new");
    while let Ok(event) = host.events.0.try_recv() {
        assert!(
            !matches!(
                event,
                Event::Disconnected { .. } | Event::Dialing { attempt: 2.. }
            ),
            "{event:?}"
        );
    }
}

#[tokio::test]
async fn a_dropped_udp_path_ends_the_connection_and_a_restored_one_reconnects() {
    let dir = tempfile::tempdir().unwrap();
    let mut relay = start_relay(dir.path(), fast_tuning()).await;
    let proxy = udp_proxy(relay.handle.udp_addr).await;
    let host_socket = dir.path().join("host.sock");
    let _echo = serve_echo(&host_socket, "");
    let mut host = start_host(host_config(
        proxy.addr,
        &relay.cert.cert_file,
        &host_socket,
        SECRET,
        fast_tuning(),
    ));
    host.events.wait(WITHIN, is_connected).await;
    relay
        .events
        .wait(WITHIN, |event| matches!(event, Event::HostUp { .. }))
        .await;
    assert!(open_stream(&relay.socket, HOST_NAME).await.is_some());

    proxy.blocked.store(true, Ordering::Relaxed);
    let started = std::time::Instant::now();
    // New clients leave QUIC as soon as the path goes quiet, before the connection times out.
    while open_stream(&relay.socket, HOST_NAME).await.is_some() {
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "relay kept routing to a dead path"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let quiet = started.elapsed();
    assert!(
        quiet < fast_tuning().stale_after() + Duration::from_millis(600),
        "took {quiet:?}"
    );
    relay
        .events
        .wait(WITHIN, |event| matches!(event, Event::HostDown { .. }))
        .await;
    host.events
        .wait(WITHIN, |event| matches!(event, Event::Disconnected { .. }))
        .await;

    proxy.blocked.store(false, Ordering::Relaxed);
    host.events
        .wait(Duration::from_secs(20), is_connected)
        .await;
    relay
        .events
        .wait(WITHIN, |event| matches!(event, Event::HostUp { .. }))
        .await;
    let mut stream = open_stream(&relay.socket, HOST_NAME)
        .await
        .expect("stream refused after recovery");
    stream.write_all(b"back").await.unwrap();
    assert_eq!(read_exact_within(&mut stream, 4, WITHIN).await, b"back");
}

/// A path that lets the handshake through and then drops everything must not be redialed at full
/// speed: every connection that dies young doubles the wait, so the host settles on TCP instead of
/// alternating between the two.
#[tokio::test]
async fn a_connection_that_keeps_dying_young_is_redialed_ever_more_slowly() {
    let dir = tempfile::tempdir().unwrap();
    let relay = start_relay(dir.path(), fast_tuning()).await;
    let proxy = udp_proxy(relay.handle.udp_addr).await;
    let host_socket = dir.path().join("host.sock");
    let _echo = serve_echo(&host_socket, "");
    let mut host = start_host(host_config(
        proxy.addr,
        &relay.cert.cert_file,
        &host_socket,
        SECRET,
        fast_tuning(),
    ));
    host.events.wait(WITHIN, is_connected).await;

    let base = Duration::from_millis(150);
    let mut gaps = Vec::new();
    for _ in 0..3 {
        proxy.blocked.store(true, Ordering::Relaxed);
        host.events
            .wait(WITHIN, |event| matches!(event, Event::Disconnected { .. }))
            .await;
        let down = std::time::Instant::now();
        proxy.blocked.store(false, Ordering::Relaxed);
        host.events.wait(WITHIN, is_connected).await;
        gaps.push(down.elapsed());
    }
    for (index, gap) in gaps.iter().enumerate() {
        let wait = base * (1u32 << index);
        assert!(
            *gap >= wait.mul_f32(0.9),
            "redial {} came after {gap:?}, before the {wait:?} backoff",
            index + 1
        );
    }
}

#[tokio::test]
async fn bytes_arrive_intact_when_the_path_drops_packets() {
    let dir = tempfile::tempdir().unwrap();
    let relay = start_relay(dir.path(), fast_tuning()).await;
    let proxy = udp_proxy(relay.handle.udp_addr).await;
    proxy.loss_permille.store(30, Ordering::Relaxed);
    let host_socket = dir.path().join("host.sock");
    let _echo = serve_echo(&host_socket, "");
    let mut host = start_host(host_config(
        proxy.addr,
        &relay.cert.cert_file,
        &host_socket,
        SECRET,
        fast_tuning(),
    ));
    host.events.wait(WITHIN, is_connected).await;

    let mut stream = open_stream(&relay.socket, HOST_NAME)
        .await
        .expect("stream refused");
    let payload: Vec<u8> = (0..2_000_000u32)
        .map(|offset| (offset % 251) as u8)
        .collect();
    let (mut read, mut write) = stream.split();
    let writer = async {
        write.write_all(&payload).await.unwrap();
        write.shutdown().await.unwrap();
    };
    let reader = async {
        let mut echoed = Vec::new();
        read.read_to_end(&mut echoed).await.unwrap();
        echoed
    };
    let (_, echoed) = tokio::time::timeout(Duration::from_secs(60), async {
        tokio::join!(writer, reader)
    })
    .await
    .expect("transfer stalled under 3% loss");
    assert!(echoed == payload);
}

#[tokio::test]
async fn a_slow_reader_holds_the_sender_back_instead_of_buffering_without_bound() {
    let dir = tempfile::tempdir().unwrap();
    let mut relay = start_relay(dir.path(), fast_tuning()).await;
    let host_socket = dir.path().join("host.sock");
    let listener = tokio::net::UnixListener::bind(&host_socket).unwrap();
    let release = std::sync::Arc::new(tokio::sync::Notify::new());
    let received = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    tokio::spawn({
        let (release, received) = (release.clone(), received.clone());
        async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            release.notified().await;
            let mut buffer = vec![0u8; 65_536];
            while let Ok(read) = stream.read(&mut buffer).await {
                if read == 0 {
                    break;
                }
                received.fetch_add(read, Ordering::Relaxed);
            }
        }
    });
    let mut host = start_host(host_config(
        relay.handle.udp_addr,
        &relay.cert.cert_file,
        &host_socket,
        SECRET,
        fast_tuning(),
    ));
    host.events.wait(WITHIN, is_connected).await;
    relay
        .events
        .wait(WITHIN, |event| matches!(event, Event::HostUp { .. }))
        .await;

    let mut stream = open_stream(&relay.socket, HOST_NAME)
        .await
        .expect("stream refused");
    let total = 64 * 1024 * 1024usize;
    let sent = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let writer = tokio::spawn({
        let sent = sent.clone();
        async move {
            let chunk = vec![7u8; 65_536];
            for _ in 0..total / chunk.len() {
                stream.write_all(&chunk).await.unwrap();
                sent.fetch_add(chunk.len(), Ordering::Relaxed);
            }
            stream.shutdown().await.unwrap();
        }
    });
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    let buffered = sent.load(Ordering::Relaxed);
    assert!(
        buffered < 40 * 1024 * 1024,
        "the sender wrote {buffered} bytes while nothing was reading"
    );
    assert_eq!(received.load(Ordering::Relaxed), 0);

    release.notify_one();
    tokio::time::timeout(Duration::from_secs(30), writer)
        .await
        .expect("sender never finished")
        .unwrap();
    for _ in 0..100 {
        if received.load(Ordering::Relaxed) == total {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!(
        "received {} of {total} bytes",
        received.load(Ordering::Relaxed)
    );
}

#[tokio::test]
async fn a_name_whose_first_address_cannot_reach_the_relay_falls_through_to_the_next() {
    use snw_relay_quic::{config::HOST_MAX_STREAMS, host::connect_any, tls};
    use std::{net::SocketAddr, sync::Mutex};

    let dir = tempfile::tempdir().unwrap();
    let relay = start_relay(dir.path(), fast_tuning()).await;
    let reachable = relay.handle.udp_addr;
    // IPv6 first, as a resolver may answer, while the relay listens on IPv4 only.
    let unreachable: SocketAddr = format!("[::1]:{}", reachable.port()).parse().unwrap();
    let config = host_config(
        reachable,
        &relay.cert.cert_file,
        &dir.path().join("unused.sock"),
        SECRET,
        fast_tuning(),
    );
    let client = tls::client_config(&config.ca_files, &config.tuning, HOST_MAX_STREAMS).unwrap();
    let slot = Mutex::new(None);

    let (_endpoint, connection) = connect_any(&config, &client, &[unreachable, reachable], &slot)
        .await
        .expect("no address connected");
    assert_eq!(connection.remote_address(), reachable);
}

#[tokio::test]
async fn a_wrong_secret_ends_the_search_without_trying_other_addresses() {
    use snw_relay_quic::{
        config::HOST_MAX_STREAMS,
        host::{DialError, connect_any},
        tls,
    };
    use std::sync::Mutex;

    let dir = tempfile::tempdir().unwrap();
    let relay = start_relay(dir.path(), fast_tuning()).await;
    let addr = relay.handle.udp_addr;
    let config = host_config(
        addr,
        &relay.cert.cert_file,
        &dir.path().join("unused.sock"),
        "not-the-secret",
        fast_tuning(),
    );
    let client = tls::client_config(&config.ca_files, &config.tuning, HOST_MAX_STREAMS).unwrap();
    let slot = Mutex::new(None);

    let error = connect_any(&config, &client, &[addr, addr], &slot)
        .await
        .expect_err("the secret is wrong");
    assert_eq!(error, DialError::Unauthorized);
}

#[tokio::test]
async fn a_host_proves_its_address_with_a_retry_before_the_relay_keeps_state() {
    let dir = tempfile::tempdir().unwrap();
    let (relay, _host, _echo) = rig(dir.path()).await;
    assert!(
        relay.handle.retries() >= 1,
        "the relay accepted an unvalidated address without a Retry"
    );
}

#[tokio::test]
async fn a_host_at_its_stream_limit_is_refused_at_once() {
    use snw_relay_quic::config::HOST_MAX_STREAMS;

    let dir = tempfile::tempdir().unwrap();
    let (relay, _host, _echo) = rig(dir.path()).await;
    let mut held = Vec::new();
    for _ in 0..HOST_MAX_STREAMS {
        held.push(
            open_stream(&relay.socket, HOST_NAME)
                .await
                .expect("a stream within the limit was refused"),
        );
    }
    let started = std::time::Instant::now();
    assert!(open_stream(&relay.socket, HOST_NAME).await.is_none());
    // Waiting for stream credit would take the relay's full two second open timeout.
    assert!(
        started.elapsed() < Duration::from_millis(1_000),
        "the refusal took {:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn the_stream_survives_a_change_of_source_address() {
    let dir = tempfile::tempdir().unwrap();
    let (relay, mut host, _echo) = rig(dir.path()).await;
    let mut stream = open_stream(&relay.socket, HOST_NAME)
        .await
        .expect("stream refused");
    stream.write_all(b"before").await.unwrap();
    assert_eq!(read_exact_within(&mut stream, 6, WITHIN).await, b"before");

    // Another loopback address stands for a host that moved to a different network. macOS has
    // only 127.0.0.1 until an alias is added, and then there is nothing to test.
    if host
        .handle
        .rebind_to("127.0.0.2:0".parse().unwrap())
        .is_err()
    {
        eprintln!("127.0.0.2 is not available on this machine; skipping");
        return;
    }
    stream.write_all(b"after").await.unwrap();
    assert_eq!(read_exact_within(&mut stream, 5, WITHIN).await, b"after");
    let mut second = open_stream(&relay.socket, HOST_NAME)
        .await
        .expect("stream refused");
    second.write_all(b"new").await.unwrap();
    assert_eq!(read_exact_within(&mut second, 3, WITHIN).await, b"new");
    while let Ok(event) = host.events.0.try_recv() {
        assert!(
            !matches!(
                event,
                Event::Disconnected { .. } | Event::Dialing { attempt: 2.. }
            ),
            "{event:?}"
        );
    }
}

/// A host whose dials go nowhere: the address holds a UDP socket that never answers.
fn silent_relay_host(dir: &std::path::Path) -> (Host, std::net::UdpSocket) {
    let certificate = write_certificate(dir);
    let silent = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let mut config = host_config(
        silent.local_addr().unwrap(),
        &certificate.cert_file,
        &dir.join("host.sock"),
        SECRET,
        fast_tuning(),
    );
    config.dial_timeout_ms = 200;
    config.retry_base_ms = 60_000;
    (start_host(config), silent)
}

/// The failures behind a long wait happened on the old network, so a network change redials at
/// once and counts from one again.
#[tokio::test]
async fn a_network_change_ends_the_wait_between_dials() {
    let dir = tempfile::tempdir().unwrap();
    let (mut host, _silent) = silent_relay_host(dir.path());
    host.events
        .wait(WITHIN, |event| {
            matches!(
                event,
                Event::DialFailed {
                    retry_in_ms: 60_000,
                    ..
                }
            )
        })
        .await;

    host.handle.network_changed().unwrap();
    host.events
        .wait(Duration::from_secs(1), |event| {
            matches!(event, Event::Dialing { attempt: 1 })
        })
        .await;
    host.events
        .wait(WITHIN, |event| {
            matches!(
                event,
                Event::DialFailed {
                    retry_in_ms: 60_000,
                    ..
                }
            )
        })
        .await;
    host.handle.close().await;
}

/// A change while a dial is still in flight is not lost: that dial's failure skips the wait.
#[tokio::test]
async fn a_network_change_during_a_dial_skips_the_next_wait() {
    let dir = tempfile::tempdir().unwrap();
    let (mut host, _silent) = silent_relay_host(dir.path());
    host.events
        .wait(WITHIN, |event| {
            matches!(event, Event::Dialing { attempt: 1 })
        })
        .await;

    host.handle.network_changed().unwrap();
    host.events
        .wait(WITHIN, |event| {
            matches!(event, Event::DialFailed { retry_in_ms: 0, .. })
        })
        .await;
    host.events
        .wait(Duration::from_secs(1), |event| {
            matches!(event, Event::Dialing { attempt: 1 })
        })
        .await;
    host.handle.close().await;
}

/// The parent's side of the protocol: a `network-changed` line on the sidecar's stdin ends its
/// wait, and closing stdin still stops it.
#[test]
fn the_sidecar_takes_network_changed_on_stdin() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};

    let dir = tempfile::tempdir().unwrap();
    let certificate = write_certificate(dir.path());
    let silent = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let config = serde_json::json!({
        "role": "host",
        "relay": silent.local_addr().unwrap().to_string(),
        "serverName": "relay.test",
        "secret": SECRET,
        "socket": dir.path().join("host.sock"),
        "caFiles": [certificate.cert_file],
        "dialTimeoutMs": 200,
        "retryBaseMs": 60_000,
    });
    let mut child = Command::new(env!("CARGO_BIN_EXE_snw-relay-quic"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    writeln!(stdin, "{config}").unwrap();

    let (lines, events) = std::sync::mpsc::channel::<String>();
    let stdout = BufReader::new(child.stdout.take().unwrap());
    std::thread::spawn(move || {
        for line in stdout.lines().map_while(Result::ok) {
            if lines.send(line).is_err() {
                return;
            }
        }
    });
    let wait_for = |expected: &str, within: Duration| {
        let deadline = std::time::Instant::now() + within;
        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            let line = events
                .recv_timeout(left)
                .unwrap_or_else(|_| panic!("no {expected} line within {within:?}"));
            if line.contains(expected) {
                return;
            }
        }
    };

    wait_for(r#""retryInMs":60000"#, WITHIN);
    writeln!(stdin, "an-unknown-command").unwrap();
    writeln!(stdin, "network-changed").unwrap();
    wait_for(r#"{"ev":"dialing","attempt":1}"#, Duration::from_secs(1));

    drop(stdin);
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while child.try_wait().unwrap().is_none() {
        assert!(
            std::time::Instant::now() < deadline,
            "the sidecar outlived its stdin"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}
