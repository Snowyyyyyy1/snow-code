# Self-hosted VPS relay

Reach your Snow Code hosts from anywhere with the Snow Code web, desktop, and mobile apps, without opening ports on your home or office network, using a small VPS you control instead of the hosted [T3 Connect](./remote-access.md#t3-connect-recommended) service.

Each host dials out to the relay and keeps one or two multiplexed TLS 1.3 connections open, each carrying many independent streams. Behind nginx (`--behind-nginx`), nginx terminates outer Let's Encrypt TLS 1.3 on port 443 and forwards raw HTTP/1.1 + WebSocket traffic to the relay's loopback L7 listener (`127.0.0.1:28444`). The relay routes each request by its `Host` header onto a `raw-http` stream to that host. All application payloads stay end-to-end encrypted at the application layer (`X25519 + ML-KEM-768 + PSK` / `AES-256-GCM`) inside `POST /_e2ee/v1/http` and `GET /ws?e2ee=1`. A host or relay from before the mux design keeps working with a new one: they fall back to the older pool of idle connections on their own.

Choose this over T3 Connect when you want the relay infrastructure under your own control, or when policy forbids third-party relays. T3 Connect is simpler and needs none of this setup.

## Trust boundary, in plain language

The relay is a byte forwarder with a narrow view:

**The relay cannot read your app traffic.** Application HTTP requests (`POST /_e2ee/v1/http`) and WebSocket frames (`GET /ws?e2ee=1`) are end-to-end encrypted between each paired client and your host using hybrid post-quantum key exchange (`X25519 + ML-KEM-768 + PSK`) and `AES-256-GCM`, bound to the pairing secret (`#ek=` in the URL fragment, never sent over HTTP). Even when nginx terminates outer TLS 1.3 on port 443, neither nginx, the relay, nor a mis-issued CA certificate can decrypt or forge your traffic. A compromised relay can drop or delay connections, but not read or tamper with them.

**The relay does see metadata:** client IP addresses, the host names clients ask for, connection times, and byte counts. This is inherent to routing — any relay you or anyone operates sees the same.

**One exception: webhook bodies.** Third-party services (GitHub, Linear, payment providers, your own automation) can't pin your host's key, so their webhooks can't travel the end-to-end encrypted path. Instead, the relay accepts webhooks at its own HTTPS endpoint, stores them in a SQLite database, and your host pulls them when it can. **The relay operator can read webhook bodies.** Two consequences:

- Your host must verify the third party's webhook signature before acting on any webhook delivered through the relay. Turn on **Require signature** when you create the webhook task (see [scheduled tasks and webhooks](./project-settings.md#webhook-automations)); a relayed webhook without a valid signature should never run anything.
- Treat webhook payloads as visible to whoever runs the VPS. Most providers' payloads are metadata, not secrets.

**Host secrets are never stored on the relay.** Each host authenticates to the relay with a secret; the relay stores only its SHA-256 hash. Stealing the relay's config file does not reveal any secret. A secret maps to exactly one host name, so one host's secret can never claim another host's traffic.

## What you need

- A small VPS (1 vCPU / 512 MB is plenty) running a current Linux, with a public IPv4 address.
- A domain you control and access to its DNS.
- One public TCP port for the relay — **443** is strongly recommended because it needs no port in URLs. Port **80** must stay reachable if you use Let's Encrypt's HTTP-01 challenge (the relay itself never uses port 80, so certbot can share the machine).
- Optional: the same port number open for UDP, and 2 GB of memory for the one-time build, if you turn on QUIC (see below).

## DNS records

The relay serves everything on one port, sorting connections by TLS server name. Both its own name and every host name must point at the VPS:

```
relay.example.com      A     203.0.113.10     ← the relay's own name
mini.example.com       A     203.0.113.10     ← one per host
book.example.com       A     203.0.113.10
```

- The relay name must differ from every host name — the relay refuses to start otherwise, because cookies do not separate by port and the two would collide. Sibling names as shown above are the simplest way to keep them apart.
- Add `AAAA` records too if your VPS has IPv6; if v6 clients then fail to connect, see [troubleshooting](#troubleshooting).
- Serving many hosts? A wildcard record (for example `*.t3h.example.com A 203.0.113.10` with host names like `mini.t3h.example.com`) covers them all with one entry.

## The relay certificate

Hosts verify the relay's certificate against the public CA system store, exactly like a browser would. A self-signed certificate will not work. You need a certificate for the **relay name only** — never for host names, because apps pin host keys instead of trusting CAs.

The usual choice is Let's Encrypt via certbot's HTTP-01 challenge:

```sh
apt-get install certbot
certbot certonly --standalone --http-01 -d relay.example.com --agree-tos -m you@example.com
```

HTTP-01 needs port 80 reachable from the internet, which stays free because the relay listens only on 443 — issuance and renewal work while the relay runs. If a web server such as nginx already answers on port 80, let certbot use its web root instead: `certbot certonly --webroot -w /var/www/html -d relay.example.com` (the directory nginx serves for `/.well-known/acme-challenge/`). DNS-01 (certbot DNS plugins or acme.sh) or a certificate you already have also work.

**CAA records.** If your DNS zone has no CAA records, any public CA may issue for your names — that is the normal baseline and Let's Encrypt will work. If you do use CAA, beware that it inherits down the tree: a CAA record on `example.com` applies to `relay.example.com` unless a closer record overrides it. A CAA record that doesn't name your CA makes issuance fail — the fix is a record like:

```
relay.example.com   CAA   0 issue "letsencrypt.org"
```

The same rule applies per name if you ever issue certificates for host names. For app-only use you don't need any: apps verify the host key fingerprint, not a CA chain.

**Renewal.** The relay reads its certificate once at startup, so renewals need a copy and a restart. Certbot can do both with a deploy hook at `/etc/letsencrypt/renewal-hooks/deploy/t3-vps-relay.sh`:

```sh
#!/bin/sh
cp -L "$RENEWED_LINEAGE/fullchain.pem" /etc/vps-relay/tls/relay.crt
cp -L "$RENEWED_LINEAGE/privkey.pem" /etc/vps-relay/tls/relay.key
chown 1000:1000 /etc/vps-relay/tls/relay.crt /etc/vps-relay/tls/relay.key
chmod 0600 /etc/vps-relay/tls/relay.key
docker compose -f /etc/vps-relay/docker-compose.yml restart
```

Make it executable (`chmod +x`). The `1000` uid is the unprivileged user the container runs as; see the security notes.

## Install

On the VPS, with the DNS records already in place and the certificate issued:

```sh
git clone https://github.com/Snowyyyyyy1/snow-code.git
cd snow-code
sudo infra/vps-relay/install.sh --relay-name relay.example.com --host mini.example.com
```

Repeat `--host` for every host you want to serve. The script:

1. installs Docker if missing (via the official get.docker.com script, which runs as root like any system package installer),
2. validates and copies the certificate — by default certbot's `fullchain.pem`/`privkey.pem` for the relay name, or pass `--cert`/`--key`,
3. builds the relay image from the checkout,
4. mints one random secret per host and writes `/etc/vps-relay/config.json`,
5. starts the relay with docker compose and waits for its health check.

It prints each host secret **once**. The relay keeps only the hashes, so there is no way to display them again — paste each one into its host's VPS relay settings right away, together with the endpoint `https://relay.example.com` and the host name you chose.

Pass `--port 8443` (for example) only when port 443 is already occupied and you do not want to share it. The installer writes the same port into the relay config and compose publish rule, and prints the endpoint with that port. Rerunning the installer reads the port back from an existing config unless `--port` overrides it. To keep nginx on 443 instead, see [sharing port 443 with nginx](#share-port-443-with-nginx).

**What no script can do for you:** create the DNS records and satisfy the CA's domain check. Both have to be true before the install can succeed — DNS first, then the certificate, then the script.

## Share port 443 with nginx (L7 HTTP blind relay)

If nginx already serves websites on port 443, add `--behind-nginx` to the install command. nginx keeps port 443 inside its existing `http {}` block, terminates outer Let's Encrypt TLS 1.3 for your Snow Code host names, and proxies raw HTTP/1.1 + WebSocket traffic to the relay's loopback L7 listener on `127.0.0.1:28444` (not reachable from the internet). Your existing nginx sites on port 443 do not need to change and keep working while the relay restarts or is upgraded.

```sh
sudo infra/vps-relay/install.sh --behind-nginx --relay-name relay.example.com --host mini.example.com
```

The relay's host-agent and webhook TLS listener binds port `8443` by default (override with `--port`), and its L7 blind HTTP/WS listener binds `127.0.0.1:28444` (override with `--http-port`). The installer never edits nginx. It renders `/etc/vps-relay/nginx-http.conf` from `infra/vps-relay/nginx/snow-relay-http.conf` and prints three steps:

1. Point `ssl_certificate` / `ssl_certificate_key` in `/etc/vps-relay/nginx-http.conf` at your Let's Encrypt certificate covering the configured host names (for example a wildcard certificate for `*.r2.relay.example.com`).
2. Include `/etc/vps-relay/nginx-http.conf` inside `http {}` in `nginx.conf`. Do not add `keepalive` to `upstream snow_relay_http` — each L7 connection to `127.0.0.1:28444` binds to one host route based on its first `Host` header.
3. Run `nginx -t && nginx -s reload`.

To move a relay that is already installed behind nginx, rerunning with `--behind-nginx` is refused until `config.json` enables `httpPort`: edit `listen` in `/etc/vps-relay/config.json` to `{ "host": "0.0.0.0", "port": 8443, "httpHost": "0.0.0.0", "httpPort": 28444 }`, then rerun with `--behind-nginx`, which publishes `127.0.0.1:28444` and writes `/etc/vps-relay/nginx-http.conf`. Reinstalling with `--force-config` avoids the manual edit but mints new host secrets.

The host-agent and webhook endpoint is `https://relay.example.com:8443`, while paired clients reach each host on standard port 443 (`https://mini.example.com`). Issue the relay's certificate with certbot's web root method (see above) or DNS-01, because nginx owns port 80 too.

Do not publish `28444` to the internet: it trusts `X-Real-IP` / `X-Forwarded-For` from nginx for client address logging. Rerunning the installer keeps this mode.

## Move a relay to another address

Apps paired with end-to-end encryption follow the host to a new relay address on their own, as long as they are connected when the host's relay settings change. Change the host's relay endpoint while the old relay still runs, wait a few seconds, then retire the old address.

When the host keeps its name and only the relay's port changes, an app paired before end-to-end encryption, or one that was offline during the move, shows that the host moved to a new address instead of reconnecting forever. On web, desktop, and mobile, choose **Pair again**: a device with a connected environment that links to the host with full access pairs in one step, and any other device opens **Add environment** with the new address filled in for a fresh pairing link. The one-step pairing removes the old address; otherwise remove it from the environment's routes in **Settings → Connections**.

## Connect each host

On every host named in the installer:

1. Open **Settings → Connections → VPS relay** on that host.
2. Turn on **Enable VPS relay**.
3. Enter the relay endpoint exactly as the installer printed it (`https://relay.example.com`, including a port when you used one), the host's own DNS name, and that host's secret.
4. Save and wait for **Relay connected**; two relay links is the normal steady state (a host talking to an older relay shows six idle streams instead).

No inbound port is needed on the host network; the host only dials out to the relay. The host generates its own TLS key on first use and never sends it anywhere.

When the relay is connected, the host's **Connections** page offers a pairing link for the relay endpoint. That link carries the E2EE pairing secret in its `#ek=` URL fragment so web, desktop, and mobile clients establish end-to-end encrypted sessions (`POST /_e2ee/v1/http` and `GET /ws?e2ee=1`) over standard HTTPS/WSS.

On a headless host, run `snw pair --relay` instead. It prints the same pairing link and QR code, and refuses while the relay is disabled or not connected.

Webhooks need no manual path rewriting for scheduled tasks: once the VPS relay settings are enabled, new webhook tasks display a relay URL of the form below. Relay-delivered scheduled-task webhooks must use a third-party signature; unsigned tasks are rejected. Workflow hooks do not yet have a separate signing secret, so this release does not accept them through the relay.

### Direct on the same network

Turn on **Allow LAN direct (pinned HTTPS)** in the same settings to skip the VPS when a paired app shares a network with the host. The host then opens a second port on its local network, one above its own port (3774 next to the default 3773, or any free port when that one is taken). That port presents the same host key as the relay route. A paired app learns the address on its own, checks the same pin there, and moves to it without dropping open threads. When you leave the network, the app falls back to the relay within about a second of noticing the change.

It is off by default because it opens a port on your local network. When the server listens on one specific address, the port listens only on that address. Otherwise it listens on every interface, even when the server itself only accepts connections from this computer. Only private addresses can connect, but that includes everyone on the same Wi-Fi (in a café, too) and carrier-grade NAT addresses (100.64.0.0/10). They see the same pinned TLS and still need a paired device's credentials, as on the relay. A device that cannot check the pin never uses the port: browsers and the desktop app keep using the relay. The settings page shows the port while it listens, or that it could not open one; the server log has the reason. Turn it off again in the same place to close the port.

Clash or Surge in fake-IP mode on the app's device can capture the host's address. When the connection details name a proxy's fake IP, add the host's name to `fake-ip-filter` on that device and send private networks `DIRECT`.

### Add a host later

```sh
docker run --rm t3-vps-relay:local secret book.example.com
```

Paste the printed JSON entry into the `hosts` array of `/etc/vps-relay/config.json`, then `docker compose -f /etc/vps-relay/docker-compose.yml restart`. Give the printed secret to that host only. To rotate a host's secret, mint a new one the same way and replace its entry — the host can't connect between the restart and the settings update, so rotate during quiet hours.

### Configuration reference

`/etc/vps-relay/config.json` as written by the installer (`--behind-nginx` adds `"httpHost": "0.0.0.0", "httpPort": 28444` and uses `"port": 8443`):

```json
{
  "listen": { "host": "0.0.0.0", "port": 8443, "httpHost": "0.0.0.0", "httpPort": 28444 },
  "relayName": "relay.example.com",
  "tls": { "certFile": "tls/relay.crt", "keyFile": "tls/relay.key" },
  "hooks": { "databaseFile": "/var/lib/vps-relay/hooks.sqlite" },
  "hosts": [{ "name": "mini.example.com", "secretSha256": "<64 hex chars>" }]
}
```

Optional: `"mux": false` makes the relay refuse multiplexed links so every host uses the older pool. Omit `httpHost` / `httpPort` when running standalone on port `443` without nginx in front.

Certificate paths are relative to the config file; the hooks database path is absolute inside the container and lives on the `hooks-data` docker volume. Use port 443 unless another service already occupies it. A custom port works because hosts advertise pairing URLs with that port, but every endpoint and webhook URL must then include it explicitly.

## Operate

Everything goes through the generated compose file:

```sh
cd /etc/vps-relay   # or pass -f /etc/vps-relay/docker-compose.yml
docker compose ps            # state and health
docker compose logs -f       # JSON event log
docker compose restart       # needed after certificate renewal
docker compose stop / start
```

### Logs

One JSON object per line. The most useful events:

| event                                                      | meaning                                                                 |
| ---------------------------------------------------------- | ----------------------------------------------------------------------- |
| `listen`                                                   | startup; shows relay name and host count                                |
| `host-up` / `host-down`                                    | a host attached or went offline; `transport` is `mux` or `pool`         |
| `link-down` / `link-drain`                                 | one mux link closed, with the reason / a host sent DRAIN on it          |
| `drain`                                                    | the relay is stopping and drained every host's links                    |
| `client` / `http-client` `result:spliced`                  | a client (TLS passthrough or L7 HTTP/WS) was spliced onto a host stream |
| `splice-end`                                               | that client finished; carries byte counts and the link's `rtt` ms       |
| `client` `result:unknown-host` / `host-offline` / `no-sni` | a connection was closed before TLS — see troubleshooting                |
| `hook-held` / `hook-pull` / `hook-ack`                     | webhook stored / read by host / deleted                                 |
| `hook-refused` / `hook-rate-limited`                       | webhook caps or rate limits fired                                       |
| `agent-reject`                                             | a bad secret was presented — `reason:secret`                            |

Payload bytes, hook tokens, hook ids, and secrets are never logged — only metadata.

### Upgrade

```sh
cd snow-code && git pull
sudo infra/vps-relay/install.sh
```

The rerun keeps the existing config and secrets, rebuilds the image, and restarts the relay. The relay first tells every host to open no new streams and waits up to 8 seconds for the open ones. Downtime after that is a few seconds; hosts reconnect automatically within seconds and clients may need one retry.

### Backup and restore

In order of importance:

1. **`/etc/vps-relay/config.json`** — the only irreplaceable file. It holds no secrets, but rebuilding the host list by hand means re-minting every secret and reconfiguring every host.
2. **TLS key and certificate** — re-issuable from your CA, so backup is optional.
3. **The hooks volume** — transient by design (entries expire after 24 hours), so most operators skip it. To include it:

   ```sh
   docker run --rm -v t3-vps-relay_hooks-data:/data:ro -v /root/relay-backup:/backup alpine \
     tar czf /backup/hooks-data.tar.gz -C /data .
   ```

Restore on a new machine: install Docker, restore `/etc/vps-relay`, put the volume contents back (create the volume once by starting the relay, stop it, extract the tarball into it), then run the installer. Host secrets live in each host's Snow Code settings, not on the relay, so a restored relay needs no host-side changes as long as the config's hashes are intact.

### Uninstall

```sh
docker compose -f /etc/vps-relay/docker-compose.yml down -v   # -v drops the hooks volume
sudo rm -rf /etc/vps-relay
docker image rm t3-vps-relay:local
```

Nothing else is installed system-wide; the checkout can go too. Hosts keep their relay settings until you clear them, so turn the relay off in each host's settings or they keep trying to reconnect.

## Optional: QUIC between a host and the relay

By default a host holds TCP connections to the relay. In our lab tests with simulated packet loss (1% to 5%), a QUIC connection kept a host's throughput up where TCP stalled, and a lost packet delayed one client instead of all of them. With no loss it is no faster than TCP. You turn it on once, on the relay. Hosts notice it by themselves and fall back to TCP on their own whenever UDP does not get through. Clients are not affected: they connect to the relay over TCP as before.

1. **Install with QUIC.** Add `--quic` to the install command. It downloads a prebuilt static sidecar binary from the release this checkout pins and checks its SHA-256 before it builds the image, so nothing compiles Rust on the VPS. It then publishes the UDP port (`"443:443/udp"`), and enables QUIC in a new `config.json`. The installer stops before building if the UDP port is already taken. Rerunning the installer without the flag keeps QUIC when the config enables it. A relay installed without QUIC keeps its config on a rerun with `--quic`: add `"quic": { "enabled": true }` to `/etc/vps-relay/config.json` yourself and restart.
2. **Open the UDP port.** Allow UDP on the same port number as the relay's agent TCP port (`443` standalone, or `8443` with `--behind-nginx`) in the VPS firewall and in your provider's network rules. Use `"port"` inside `quic` in the config to override the UDP port. The log shows `quic-listening` when the relay accepts QUIC.
3. **Nothing to do at the hosts.** A relay with QUIC on says so when a host connects. The host then tries QUIC in the background, and the relay settings show `Using QUIC` once it is up and `TCP` while it is not. A relay without QUIC, and a relay from before this feature, never makes a host try it.

If UDP is blocked, the host keeps retrying (up to every 5 minutes), logs each failed dial as a warning, and stays on TCP. A host that loses QUIC mid-session is served over TCP again within a few seconds; connections already open over QUIC reconnect.

## Webhooks

Point third-party webhook senders at:

```
https://relay.example.com/v1/hooks/<host>/<hookId>/<token>
```

with `GET`, `POST`, `PUT`, or `PATCH` and any query string. The host fills in the real hook id and token when it creates a webhook and shows you the finished URL then. Behavior worth knowing as an operator:

- The relay answers `202 {"queued":true,"deliveryId":"…"}` whether the host is online or not. It does not validate the token — it can't, only the host can — so treat the URL itself as the bearer secret it is and don't embed it anywhere public.
- Delivery is at-least-once: a host that crashes after processing but before acknowledging sees the webhook again and deduplicates by `deliveryId`. Rows are only deleted by acknowledgment.
- Caps per relay: 1000 held webhooks, 200 per host, 100 per hook, 50 MiB of bodies (at most 10 MiB per host), 1 MiB per request, 24-hour expiry. Past the caps new webhooks get `503 inbox_full`; abuse rates get `429`. An offline-too-long host shows up as a full inbox — check `host-down` in the logs.
- Transport, proxy, cookie, and tracing headers are dropped before storage; webhook signature headers are preserved so the host can verify the sender.

## Security notes

- **"Private network only" does not cover the relay.** A server started with `--lan`, and a background service unless `T3CODE_LAN=false` turns it off, listens on private networks only: that limits who can reach its own port. The relay is a separate way in that you turned on, so its connections are still served, and they still need a paired device's credentials. To cut the host off from the internet completely, also turn off **Enable VPS relay**.
- **The relay can read webhook bodies.** Require third-party webhook signatures everywhere; a valid signature is the only thing that proves a relayed webhook is genuine.
- The container runs as uid 1000, not root. The TLS key must be readable by that uid (the installer arranges this), which means a user account with the same uid on the VPS could read it too — normal for single-purpose VPSes, worth knowing on shared machines.
- One secret per host, and never reuse a secret across hosts or relays. The relay refuses duplicate names and shared hashes at startup.
- Both the relay endpoint and host connections require TLS 1.3; where both sides support it, key exchange uses post-quantum hybrid groups, and the app's device list shows which.
- Keep the attack surface small: the only ports this setup needs from the internet are the relay port (normally 443) and 80 (Let's Encrypt renewal), plus UDP on the relay port if you turn on QUIC. Everything else — SSH included — can be restricted to your own addresses.
- The relay never terminates host TLS and holds no host key, so VPS snapshots don't leak host key material. They do leak the relay TLS key and any unexpired webhook bodies — treat snapshot access accordingly.

## Troubleshooting

**The container starts unhealthy.** Read `docker compose logs relay`. Common causes: the configured port already bound (nginx or another service — share the port with `--behind-nginx`, reassign that service, or reinstall with `--port`), certificate or key unreadable by uid 1000, or a config typo (`listen`/`relayName`/`tls`/`hosts` are all required).

**Clients are cut off before TLS even starts.** The relay closes connections it can't route and logs the reason: `unknown-host` (the name isn't in the config — check DNS spelling against the `hosts` entries), `host-offline` (the host has no open link), `no-sni` or `not-tls-handshake` (the client isn't speaking modern TLS).

**The host reports a certificate problem connecting to the relay.** The relay certificate isn't chaining to a public CA: you used a self-signed cert, or certbot's `cert.pem` instead of `fullchain.pem` — the missing intermediate is the classic symptom. DNS pointing at the wrong machine looks the same from the host's side.

**`agent-reject` with `reason:secret` in the logs.** The secret in the host's settings doesn't match the config entry — usually a paste error or a rotated secret that only changed on one side.

**Webhooks return `404`.** The host segment of the URL doesn't match a configured host name exactly (they are case-sensitive, lowercase in practice), or the path is missing a segment. `503 inbox_full` means the host has been offline long enough for the caps to fill — check `host-down` events.

**IPv6 clients can't connect.** Check what the publish covers in `docker compose ps`: a `[::]` binding means Docker's proxy accepts IPv6, an `0.0.0.0`-only binding means it doesn't. Docker versions and daemon configs differ here — enable IPv6 in the Docker daemon or publish an explicit `[::]`-bound entry, then test with `curl -6` once the AAAA record exists.

**Renewed certificate not picked up.** The relay reads it once at startup — `docker compose restart` (the deploy hook in the renewal section does this for you).

**High first-connection latency after idle.** A host on the multiplexed transport never waits for a spare connection, so this should not happen. If the logs show `host-up` with `transport:pool`, the host or the relay is older than the multiplexed transport: the relay then asks the host for more idle connections on demand, which costs one extra round trip on the first connections of a burst. Upgrade the older side.

**A client dropped in the middle of a session.** `link-down` in the logs names the reason. A host that lost one of its two links keeps serving on the other and redials; clients on the lost link see their connection reset and reconnect. If nginx sits in front, a `proxy_timeout` below 20 seconds cuts links the same way.
