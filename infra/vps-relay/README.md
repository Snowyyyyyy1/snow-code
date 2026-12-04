# VPS relay

A self-hosted relay that lets clients reach Snow Code hosts with no open port at home. Each host dials out and keeps a pool of streams open to the relay. The relay reads only the SNI of each client's ClientHello, then splices the client's raw bytes onto a stream of that host. The host terminates TLS with its own key, so the relay carries only ciphertext and holds no host key. Apps check the host key against the pin they learned at pairing. The wire contract is `packages/contracts/src/vpsRelay.ts`.

One TCP port serves everything:

- SNI equal to `relayName`: the relay terminates TLS 1.3 with its own certificate and serves the agent endpoints (control WebSocket and pooled streams). Hosts authenticate with `Authorization: SnowRelay <secret>`.
- SNI of a registered, online host: the client is spliced to an idle stream. With none idle, the relay asks the host for more on its control socket and queues the client for a bounded time.
- Anything else (unknown name, offline host, no SNI, not TLS): the connection is closed before any byte is sent back.

Routing looks at the SNI only, so a host's own `acme-tls/1` handshakes pass through untouched.

## Build and run

```sh
vp install
cd infra/vps-relay
vp run build                     # dist/vps-relay.mjs, one file, Node 20+
node dist/vps-relay.mjs secret mini.relay.example.com
node dist/vps-relay.mjs /etc/vps-relay/config.json
```

`secret` prints a new host secret and the matching `hosts` entry. The relay stores only the secret's SHA-256, and each secret maps to exactly one host name. Give the secret to that host only.

## Config

```json
{
  "listen": { "host": "0.0.0.0", "port": 443 },
  "relayName": "relay.example.com",
  "tls": { "certFile": "relay.crt", "keyFile": "relay.key" },
  "hosts": [{ "name": "mini.relay.example.com", "secretSha256": "<64 hex>" }]
}
```

Certificate paths are relative to the config file. Use a separate name for `relayName` rather than a host's name: cookies do not separate by port.

## Logs

JSON lines on stdout: SNI, peer address, ClientHello size, byte counts, and durations. Payload bytes and secrets are never logged.

## Measure

`vp run bench` reports p50 WebSocket echo round trips on loopback, direct to a test host and through the relay. It shows the relay process's own cost, not a network's.
