# VPS relay

A self-hosted relay that lets clients reach Snow Code hosts with no open port at home. Each host dials out and keeps a pool of streams open to the relay. The relay reads only the SNI of each client's ClientHello, then splices the client's raw bytes onto a stream of that host. The host terminates TLS with its own key, so the relay carries only ciphertext and holds no host key. Apps check the host key against the pin they learned at pairing. The wire contract is `packages/contracts/src/vpsRelay.ts`.

One TCP port serves everything:

- SNI equal to `relayName`: the relay terminates TLS 1.3 with its own certificate and serves the agent endpoints (control WebSocket and pooled streams). Hosts authenticate with `Authorization: SnowRelay <secret>`.
- SNI of a registered, online host: the client is spliced to an idle stream. With none idle, the relay asks the host for more on its control socket and queues the client for a bounded time.
- Anything else (unknown name, offline host, no SNI, not TLS): the connection is closed before any byte is sent back.

Webhooks reach the relay name over its own HTTPS endpoint, because the relay cannot read a host's TLS traffic. The relay holds each accepted webhook in a SQLite file until the host acks it, so a webhook survives an offline host and a relay restart.

Routing looks at the SNI only, so a host's own `acme-tls/1` handshakes pass through untouched.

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
- `install.sh` is the one-command path for a Linux VPS: Docker when missing, certificate copy, image build, config with minted host secrets, compose startup.
- [docs/user/self-hosted-relay.md](../../docs/user/self-hosted-relay.md) is the operator guide: DNS, certificates, secrets, upgrades, backup, webhooks, troubleshooting.

## Config

```json
{
  "listen": { "host": "0.0.0.0", "port": 443 },
  "relayName": "relay.example.com",
  "tls": { "certFile": "relay.crt", "keyFile": "relay.key" },
  "hooks": { "databaseFile": "hooks.sqlite" },
  "hosts": [{ "name": "mini.relay.example.com", "secretSha256": "<64 hex>" }]
}
```

Certificate and database paths are relative to the config file. `hooks` may be omitted; the database then defaults to `hooks.sqlite` beside the config.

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
