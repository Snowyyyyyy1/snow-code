# VPS relay

A self-hosted L7 blind relay that lets web, desktop, and mobile clients reach Snow Code hosts with no open port at home. Each host dials out and keeps one or two multiplexed TLS 1.3 connections (`snow-relay-mux/1`, or optional QUIC) open to the relay's agent listener (`listen.port`).

Behind nginx (`listen.httpPort`, default `127.0.0.1:28444`), nginx terminates outer Let's Encrypt TLS 1.3 on port 443 and proxies raw HTTP/1.1 + WebSocket connections to the relay. The relay inspects only the `Host` header (plus `X-Real-IP` / `X-Forwarded-For` for logging), opens a `mode: "raw-http"` stream on that host's mux link, and pipes raw bytes straight through. All application payloads stay end-to-end encrypted at the application layer (`X25519 + ML-KEM-768 + PSK` / `AES-256-GCM`) inside `POST /_e2ee/v1/http` and `GET /ws?e2ee=1`, so neither nginx nor the relay can read or forge traffic or holds any host E2EE key. The wire contract is `packages/contracts/src/vpsRelay.ts`.

The relay exposes up to two TCP listeners:

- **Agent and webhook TLS listener (`listen.port`, default `443` standalone or `8443` with `--behind-nginx`)**:
  - SNI equal to `relayName`: the relay terminates TLS 1.3 with its own certificate and serves the agent endpoints (the mux upgrade, legacy control WebSocket / pooled streams, and webhook pull/ack) plus third-party webhook ingress. Hosts authenticate with `Authorization: SnowRelay <secret>`.
  - SNI of a registered, online host (standalone / direct TLS passthrough): the relay opens a stream on one of that host's links and splices the client's raw TLS bytes onto it.
  - Anything else (unknown name, offline host, no SNI, not TLS): the connection is closed before any byte is sent back.
- **L7 blind HTTP/WS listener (`listen.httpHost` / `listen.httpPort`, default `127.0.0.1:28444` behind nginx)**:
  - Reads HTTP/1.1 request headers, routes by `Host` to the registered online host with `mode: "raw-http"`, and pipes raw HTTP/1.1 + WebSocket bytes (ciphertext) to the host.
  - Returns `400` on missing `Host`, `404` on unknown host, `502` when the host is offline, and `503`/`504` on drain or queue timeout.

Webhooks reach the relay name over its own HTTPS endpoint, because the relay cannot decrypt application E2EE traffic. The relay holds each accepted webhook in a SQLite file until the host acks it, so a webhook survives an offline host and a relay restart.

## Multiplexed transport (`snow-relay-mux/1`)

**Negotiation.** The host sends `GET /v1/agent/stream` over TLS 1.3 with `Connection: Upgrade`, `Upgrade: snow-relay-mux/1` and `Authorization: SnowRelay <secret>`. The relay answers `101` and echoes the token; both sides then exchange the binary frames below until the connection closes. A relay that does not know the token answers `400`, and only then does the host fall back to the legacy control WebSocket and `snow-relay-stream/1` pool. `401` (bad secret) and `503` (relay shutting down) never trigger the fallback. A new relay still serves legacy hosts; its config key `"mux": false` makes it answer `400`, which forces every host onto the legacy pool. Any pairing of old and new host with old and new relay works.

**Links.** A host keeps one link, and may keep a second so that losing one link never takes it offline. The relay serves at most two links per host and closes the oldest when a third arrives. It opens each new stream on the link with fewer open streams. Authentication is the same header as before; the relay stores only the SHA-256.

**Frames.** Every frame is a nine-byte header followed by the payload, all integers big-endian:

```
type u8 | stream ID u32 | payload length u32 | payload
```

| Type | Name          | Sender | Stream ID | Payload                                       |
| ---: | ------------- | ------ | --------- | --------------------------------------------- |
|    1 | SYN           | relay  | nonzero   | assignment JSON, UTF-8, at most 4096 bytes    |
|    2 | DATA          | both   | nonzero   | 1 to 16,375 bytes of the client's TLS session |
|    3 | FIN           | both   | nonzero   | empty                                         |
|    4 | RST           | both   | nonzero   | u32 code                                      |
|    5 | WINDOW_UPDATE | both   | nonzero   | u32 credit increment, at least 1              |
|    6 | PING          | both   | 0         | eight opaque bytes                            |
|    7 | PONG          | both   | 0         | the PING payload                              |
|    8 | DRAIN         | both   | 0         | empty                                         |
|    9 | HOOKS_PENDING | relay  | 0         | u32 count of held webhooks, at least 1        |

The relay opens every stream: it sends SYN with the next ID (1, 2, 3, ... on that connection, never reused) and then the client's raw bytes, starting with the ClientHello, as DATA. It does not wait for an answer. The host terminates TLS on the stream. A host never sends SYN or HOOKS_PENDING.

**Assignment.** The SYN payload is the JSON that the pooled protocol writes as its first line, `{"streamId","serverName","clientAddress"}`. `streamId` is an opaque relay-made string for correlation in logs and is not the header's numeric ID. `serverName` is the SNI the client sent and must equal the authenticated host's name; a host resets any stream where it does not. `clientAddress` is the peer address the relay saw, or `null`. It is for display only. Receivers ignore unknown fields. Any later transport, such as QUIC, carries the same JSON as the first message of a stream, followed by the same client bytes.

**Closing.** FIN ends one direction after the DATA before it. RST ends both directions at once and drops buffered bytes. A stream is closed when both sides have sent FIN, or after any RST. DATA after the peer's FIN, or beyond the credit, resets the stream. RST codes: 1 cancelled, 2 refused (stream limit, draining, or wrong `serverName`), 3 protocol error, 4 flow control, 5 idle timeout. Unknown codes still reset. When the connection closes, every stream on it is reset locally on both ends, so clients see their connection drop and retry. The host dials the relay again on its own.

**Flow control.** Each direction of each stream has its own credit, starting at 262,144 bytes. DATA spends one credit per byte. A sender without credit pauses that stream only. The receiver restores credit with WINDOW_UPDATE after it has passed the bytes on, and may grant more than it received to widen the window on a path with a long round trip; credit never exceeds 2^31−1. Only DATA is flow controlled, so a stalled stream cannot hold back control frames, and no stream can block another. Senders put control frames ahead of DATA and serve ready streams round robin, one frame at a time. A link also stops writing while its socket is full, so a slow peer cannot make the other end buffer without bound. A link keeps at most 4,096 control frames waiting to be written, about four times what a healthy one ever holds. Past that it closes, and the relay logs `link-down` with reason `backlog`. Only a peer that floods PINGs without reading the PONGs gets there.

**Limits and liveness.** At most 256 streams are open on a link; a host answers a SYN beyond that with RST `refused`, and the relay never exceeds it. Each end sends a PING on a fixed interval (the relay every 20 seconds, a host every 10), answers PING at once with PONG, and closes the link after a longer silence (60 and 30 seconds). The PING/PONG pair also gives the round-trip time the relay logs. The relay resets a stream with RST `idle timeout` after a long silence in both directions. DRAIN means "open no more streams here": the sender finishes the streams already open, and the relay sends it to every host before it exits. A header the receiver cannot parse closes the connection.

**Webhooks.** HOOKS_PENDING replaces the control socket's `hooks-pending` message. Held webhooks are still pulled and acked over the authenticated HTTPS endpoints below.

**Inner TLS.** The session between client and host stays TLS 1.3 with ALPN `http/1.1`. The relay never offers `h2`: iOS `URLSessionWebSocketTask` and Android OkHttp do not speak WebSocket over HTTP/2 (RFC 8441), so negotiating it would break those clients.

## QUIC transport (`snow-relay-quic/1`, optional)

A host can reach the relay over one QUIC connection instead of the mux link. It is off on both ends until you turn it on, and the relay keeps serving TCP hosts either way. Only the host-to-relay leg changes: clients still connect over TCP and verify the host key as before.

- **Turn it on.** Put a prebuilt static `snw-relay-quic` in `infra/vps-relay/quic-bin/` and build the image with `--target relay-quic` (`install.sh --quic` does both: it downloads the binary from the release pinned in `quic-binary.pins`, checks the SHA-256, or takes `--quic-binary PATH`; nothing compiles Rust on the VPS, and the default target has no sidecar), set `"quic": { "enabled": true }` in the relay config, publish the UDP port (`"443:443/udp"` standalone or `"8443:8443/udp"` with `--behind-nginx`; `install.sh --quic` writes it), and allow it in the firewall. Hosts need no setting: a relay that runs the sidecar adds `x-snow-relay-quic: 1` to the `101` it answers a host's mux upgrade and control WebSocket with, and a host that sees it dials the UDP port. A relay without `quic`, or from before this header, sends none, so the host stays on TCP.
- **Config keys.** `quic.port` is the UDP port (default: the TCP listen port). `quic.binary` is the sidecar path (default `/app/snw-relay-quic`, which the image provides). `quic.congestion` is `bbr` (default), `cubic` or `newreno`; BBR holds throughput under packet loss where CUBIC does not, and the measurements are in [docs/operations/06_relay-quic.md](../../docs/operations/06_relay-quic.md).
- **How it behaves.** The relay runs the Rust sidecar (`native/relay-quic`) and gives it the relay certificate and the host list. A host authenticates on its first stream with `Authorization: SnowRelay <secret>` and the relay checks the SHA-256, as for TCP. Each client connection is one QUIC stream: the first message is the assignment JSON, then the client's raw ClientHello. ALPN is `snow-relay-quic/1`, TLS 1.3. A relay that cannot start the sidecar logs `quic-unavailable` and carries on with TCP.
- **Fallback.** A host keeps its TCP link all the time and dials QUIC in the background with a 2 s timeout, backing off up to 5 minutes. If UDP is blocked, nothing is shown to users and nothing breaks. When a host's QUIC packets stop for 5 s (2.5 keep-alives), the relay sends new clients over TCP again. Clients already on a QUIC stream are not moved; they reconnect.
- **Logs.** `quic-listening`, `quic-host-up`, `quic-host-down`, `quic-auth-reject` and `quic-auth-rejects-suppressed` come from the sidecar, and `quic-exit` with `quic-restart` marks a sidecar that died and is started again. A spliced client logs `transport: "quic"`, `"mux"` or `"pool"`, and `quic-fallback` marks a stream the sidecar refused.
- **Build.** `vp run build:relay-quic` at the repository root builds the sidecar for the machine you are on, and `vp run test:relay-quic` tests it. CI builds the static musl binaries (`native/relay-quic/scripts/build-static.sh`, one per architecture); the `relay-quic` image target only copies one in. A maintainer pins a published release with `scripts/pin-quic-binary.sh TAG`. `bash scripts/verify-install.sh` (`vp run verify:install`) checks what `install.sh` builds, publishes and writes in each mode.

## Build and run

```sh
vp install
cd infra/vps-relay
vp run build                     # dist/vps-relay.mjs, one file, Node 22.13+ (node:sqlite)
node dist/vps-relay.mjs secret mini.relay.example.com
node dist/vps-relay.mjs /etc/vps-relay/config.json
```

`secret` prints a new host secret and the matching `hosts` entry. The relay stores only the secret's SHA-256, and each secret maps to exactly one host name. Give the secret to that host only.

## Deploy

The bundle carries every dependency in one file, so the runtime image is Node plus that file and nothing else.

- `Dockerfile` builds from the repository root (`docker build -f infra/vps-relay/Dockerfile -t t3-vps-relay:local .`) and needs BuildKit, the default in every current Docker. `Dockerfile.dockerignore` narrows the context to the relay's dependency closure.
- `docker-compose.yml` is an example layout: config and TLS read-only beside it, `hooks.sqlite` on a named volume. Keep `init: true` — as PID 1 Node never receives SIGTERM, so every stop would wait out the kill timeout.
- `install.sh` is the one-command path for a Linux VPS: Docker when missing, certificate copy, image build, config with minted host secrets, compose startup. `--behind-nginx` is the variant for a VPS whose nginx already owns port 443 (see below).
- [docs/user/self-hosted-relay.md](../../docs/user/self-hosted-relay.md) is the operator guide: DNS, certificates, secrets, upgrades, backup, webhooks, troubleshooting.

## Sharing port 443 with nginx (L7 HTTP blind relay)

A VPS that already serves websites through nginx on port 443 shares the port inside nginx's existing `http {}` block without modifying any existing site or requiring the `stream` module. `nginx/snow-relay-http.conf` terminates outer Let's Encrypt TLS 1.3 for Snow Code host names and forwards raw HTTP/1.1 + WebSocket traffic to the relay's loopback L7 listener (`127.0.0.1:28444`). All Snow Code application payloads remain end-to-end encrypted (`POST /_e2ee/v1/http` and `GET /ws?e2ee=1`), so nginx never sees plaintext.

```sh
sudo infra/vps-relay/install.sh --behind-nginx --relay-name relay.example.com --host mini.example.com
```

The flag configures the relay with `"port": 8443` (public TLS for host agent mux links and webhooks), `"httpHost": "0.0.0.0"`, and `"httpPort": 28444` (published on `127.0.0.1:28444` only), and renders `/etc/vps-relay/nginx-http.conf` from `nginx/snow-relay-http.conf`. It never edits nginx. Against an existing config without `httpPort`, it prints the migration steps instead of silently mutating `config.json`. To enable the nginx side:

1. Point `ssl_certificate` / `ssl_certificate_key` in `/etc/vps-relay/nginx-http.conf` at your Let's Encrypt certificate covering the configured host names (e.g. a wildcard cert for `*.r2.relay.example.com`).
2. Include `/etc/vps-relay/nginx-http.conf` inside `http {}` in `nginx.conf`. Existing `server` blocks on port 443 stay untouched.
3. Run `nginx -t && nginx -s reload`.

**No upstream keepalive.** Do not add `keepalive` to `upstream snow_relay_http`: each TCP connection to `127.0.0.1:28444` is bound to one host route based on its first request's `Host` header, and `Connection` is mapped to `upgrade` for WebSockets or `close` for plain HTTP.

**Why nginx in front.** Existing websites keep answering on port 443 even if the relay stops, restarts, or upgrades; only Snow Code host routes return `502` while the relay is down.

**HTTP-01 and port 80.** nginx keeps port 80 too, so certbot answers through nginx's web root (`certbot certonly --webroot -w <web root> -d relay.example.com`) or DNS-01 (required for wildcard certificates).

`vp run verify:nginx` checks all of this against a real nginx in Docker: `nginx/snow-relay-http.conf` parses; an existing HTTPS site on port 443 stays untouched and answers its own and unknown names; L7 `POST /_e2ee/v1/http` and `WSS /ws?e2ee=1` forward raw ciphertext bytes through nginx to a `mode: "raw-http"` mux host; 30 concurrent WSS clients succeed without keepalive cross-talk; the relay logs the forwarded `X-Real-IP` client address; and stopping the relay returns `502` for the relay host while the existing site keeps returning `200`. It needs Docker and pulls the pinned `nginx:1.29-alpine` image, touches no other machine, and is not part of CI. IPv6 (`listen [::]:443`) is not exercised: the test container has none.

## Config

```json
{
  "listen": { "host": "0.0.0.0", "port": 8443, "httpHost": "0.0.0.0", "httpPort": 28444 },
  "relayName": "relay.example.com",
  "tls": { "certFile": "relay.crt", "keyFile": "relay.key" },
  "hooks": { "databaseFile": "hooks.sqlite" },
  "hosts": [{ "name": "mini.relay.example.com", "secretSha256": "<64 hex>" }]
}
```

Certificate and database paths are relative to the config file. `hooks` may be omitted; the database then defaults to `hooks.sqlite` beside the config. `listen.httpHost` and `listen.httpPort` are optional and enable the L7 blind HTTP/WS listener (omit them on a standalone port-443 TLS relay).

Optional legacy keys: `"mux": false` makes the relay answer the mux upgrade with `400`, so every host uses the legacy pool; `"listen": { "proxyProtocol": true }` expects a PROXY protocol v1 line on `listen.port` (only for legacy L4 front proxies, not used with `nginx/snow-relay-http.conf`).

On `SIGTERM` the relay sends DRAIN to every host and waits up to 8 seconds for open streams before it closes the links. Hosts redial on their own. The compose files (`docker-compose.yml` and the one `install.sh` writes) give the container 15 seconds to stop.

## Webhooks

- `GET|POST|PUT|PATCH https://<relayName>/v1/hooks/<host>/<hookId>/<token>[?query]` stores the request and answers `202 {"queued":true,"deliveryId":"…"}`, online or offline. Path segments are kept byte-for-byte. The relay does not check the token; it keys caps and rate limits on the decoded hook id and token.
- Refusals: `404` for an unknown host or a malformed path, `405` for other methods (HEAD included), `413` for a body over 1 MiB, `429` past 60 per hook or 600 per host a minute, `503 inbox_full` past 1000 rows, 200 rows or 10 MiB per host, 100 rows per hook, or 50 MiB of bodies.
- Rows last 24 hours. Headers that relay, transport, proxy, cookie, or trace logic owns are dropped; webhook signature headers are kept.
- A host sends `Authorization: SnowRelay <secret>` to `GET /v1/agent/hooks?limit=N` (default and maximum 20, oldest first) and to `POST /v1/agent/hooks/<deliveryId>/ack`. A pull does not remove anything. Only an ack does, so a host that crashes before its ack gets the webhook again and dedupes by `deliveryId`.
- The control socket sends `{"type":"hooks-pending","count":N}` when a webhook is stored for an online host, and when a host attaches with webhooks waiting. Use a separate name for `relayName` rather than a host's name: cookies do not separate by port.

## Logs

JSON lines on stdout: SNI, peer address, ClientHello size, byte counts, and durations. Webhook events log the host name, delivery id, method, and byte count. Payload bytes, tokens, hook ids, and secrets are never logged.

## Measure

`vp run bench` reports p50 WebSocket echo round trips on loopback, direct to a test host and through the relay. It shows the relay process's own cost, not a network's.

Loopback hides what multiplexing changes, which is round trips. `vp run bench:links` (`scripts/bench-links.ts`) compares the legacy pool with mux for a burst of new connections, one bulk transfer, and idle cost per host; run it where loopback has a delay, for example in a Linux container with `tc qdisc add dev lo root netem delay 75ms` (150 ms round trip on every connection). `vp run bench:window` times one stream over a long path and shows why the receive window grows. Both print their usage in the file header.
