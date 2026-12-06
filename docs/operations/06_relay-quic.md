# Relay QUIC: measurements and tuning

The design is in [05_remote.md](../internals/05_remote.md#the-relay-leg-can-run-on-quic). This page
holds what changes when someone tunes or benchmarks it.

## Defaults

| Setting                                    | Default                    | Where                                                               |
| ------------------------------------------ | -------------------------- | ------------------------------------------------------------------- |
| Congestion control                         | BBR                        | `quic.congestion` in the relay config, `tuning.congestion` on stdin |
| Keep-alive                                 | 2 s, both sides            | `tuning.keepAliveMs`                                                |
| Idle timeout                               | 8 s                        | `tuning.idleTimeoutMs`                                              |
| Relay stops using a silent host after      | 2.5 keep-alives (5 s)      | derived from the keep-alive                                         |
| Streams the relay may open toward one host | 256                        | `HOST_MAX_STREAMS`                                                  |
| Handshakes in flight on the relay          | 32                         | `MAX_HANDSHAKES`                                                    |
| Dial timeout and backoff on the host       | 2 s, 5 s doubling to 5 min | `dialTimeoutMs`, `retryBaseMs`                                      |

The idle timeout must stay above the silence threshold, or the connection closes before the relay
stops routing to it.

## Why BBR

`tc netem` at 150 ms RTT and 100 Mbit with uniform random loss, one 32 MiB transfer over a model
of the TCP mux (TLS 1.3 and yamux on one connection) against quinn:

| loss | TCP mux                | QUIC CUBIC     | QUIC BBR  |
| ---- | ---------------------- | -------------- | --------- |
| 0%   | 54 Mbit/s              | 64 Mbit/s      | 62 Mbit/s |
| 1%   | 1.6 (not done in 60 s) | 3.7 (not done) | 54        |
| 5%   | 0.4 (not done)         | 0.8 (not done) | 53        |

QUIC alone does not fix loss: CUBIC collapses almost like TCP, and BBR is what holds throughput.
Linux TCP with BBR was not measured; macOS cannot use it, and hosts are macOS machines.

Where QUIC is not better: at 0% loss it opens a stream on a warm connection in the same round trip
as TCP, CUBIC queues more (probe latency 726 ms against 375 ms on TCP during a bulk transfer), and
the handshake tail under loss is as long as TCP's (p99 about 1.5 s). Where it is: a new connection
needs 2 round trips instead of 3, and at 2% loss a small request on a quiet link takes 161 ms at
the median against 320 ms, because one lost segment stalls every stream on a TCP connection.

Reproduce with [`native/relay-quic/bench`](../../native/relay-quic/bench) and
[`infra/vps-relay/scripts`](../../infra/vps-relay/scripts) (`bench:links`, `bench:window`).

## The prebuilt sidecar

The VPS never compiles Rust. `native/relay-quic/scripts/build-static.sh` builds a static musl
`snw-relay-quic` per architecture in CI, and the release workflow attaches them to the draft release
as `snw-relay-quic-linux-<arch>` with `SHA256SUMS`. After a release is published, run
`infra/vps-relay/scripts/pin-quic-binary.sh <tag>` and commit `quic-binary.pins`: `install.sh --quic`
downloads exactly those bytes and refuses any other hash. Until a release is pinned, `--quic` needs
`--quic-binary PATH`.

## Logs

The relay logs `quic-listening`, `quic-host-up`, `quic-host-down`, `quic-auth-reject` and
`quic-auth-rejects-suppressed` (a count, when rejections exceed five per ten seconds). `quic-exit`
and `quic-restart` mark a sidecar that died and its restart delay. `quic-fallback` marks a stream
the sidecar refused. A spliced client carries `transport: "quic"`, `"mux"` or `"pool"`.

The host logs a failed dial and a stopped sidecar at warn level, because a failed dial is
otherwise invisible: the TCP link carries on.

## Checks

- `cargo test --locked` in `native/relay-quic`. The source-address migration test needs a second
  loopback address (`127.0.0.2`). Linux has it; on macOS the test skips.
- `SNW_RELAY_QUIC_BINARY=<path> vp test run src/quic.test.ts` in `infra/vps-relay` runs the relay
  against the real sidecar.
- `bash infra/vps-relay/scripts/verify-install.sh` runs `install.sh` against stand-ins for Docker in
  a throwaway container and checks what each mode builds, publishes and writes.
