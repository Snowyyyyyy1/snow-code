# iroh relay

The relay that Snow Code direct (P2P) connections use instead of n0's public relays. A host and its paired apps each keep a connection to it. Through it they exchange addresses and hole punch, and it carries their QUIC packets until a direct path works. It sees only encrypted QUIC: each app checks that the host proves the node id it pinned, which it learned from the host over an authenticated session, so a relay cannot impersonate a host. The internals page is [05_remote.md](../../docs/internals/05_remote.md#direct-p2p-connections).

This is upstream `iroh-relay` 1.6.0, the version `native/iroh-direct` pins. Nothing here is Snow Code code.

## Ports

| Port | Protocol | Use                                                                      |
| ---- | -------- | ------------------------------------------------------------------------ |
| 8443 | TCP      | HTTPS and WebSocket relay. Hosts and apps dial `https://<name>:8443`.    |
| 7842 | UDP      | QUIC address discovery. Without it, hole punching rarely succeeds.       |
| 8080 | TCP      | iroh's captive-portal probe. Keep it private; nothing needs it publicly. |

8443 rather than 443 because the [VPS relay](../vps-relay/README.md) owns 443 and closes every connection whose SNI it does not route. On a machine without the VPS relay, 443 works too: change `https_bind_addr`, `relay_urls` and the compose port together.

## Deploy

1. Point a DNS name at the server, for example `iroh-relay.example.com`, and get a certificate for it (certbot or the existing reverse proxy's). Copy the chain and key to `tls/fullchain.pem` and `tls/privkey.pem` beside `docker-compose.yml`, readable by uid 1000.
2. `cp iroh-relay.toml.example iroh-relay.toml`, set the host name in `relay_urls`, and replace the token with the output of `openssl rand -hex 32`. Keep the file mode 600.
3. Open 8443/TCP and 7842/UDP in the firewall.
4. `docker compose up -d --build`. The first build compiles iroh-relay from crates.io and takes a few minutes.
5. Check: `curl -s -o /dev/null -w '%{http_code}\n' https://iroh-relay.example.com:8443/` prints `200`.
6. On each host: Settings → Access → Direct connections. Enter `https://iroh-relay.example.com:8443` and the token, then turn it on. The status line shows the host's node id once it is online.

Renewed certificates load without a restart (`cert_mode = "Reloading"`). Upgrading iroh-relay means changing the version in `Dockerfile` together with `native/iroh-direct/Cargo.toml`.

## Access

`access.shared_token` admits only clients that send the token. Hosts send it from their settings; apps learn it from the host they paired with, over their authenticated session. Anyone with the token can relay traffic through the server. The token does not keep anyone from a host: whoever knows a host's node id can try to reach it, QUIC verifies that node id, and the host's own bearer auth applies to every request. The server gives the token to sessions that may operate the host, so treat it as shared with your own devices. Rotate the token by changing it here and on every host; apps that also reach the host another way pick up the new one on their next connection, and an app whose only route is direct has to be paired again.

A host's node id lives in `secret.key` under its `iroh` state directory. Delete the file while the server is stopped to rotate the id. Apps with another route learn the new id there, and direct-only apps are paired again.

If the system DNS answers with fake IPs (Clash or Surge Fake-IP), enter the relay's real IP address in the same settings. Nothing falls back to a public DNS service.

## Local development

`iroh-relay --dev` serves plain HTTP on `127.0.0.1:3340`. Hosts accept `http://` relay URLs on loopback only, so a dev host and dev apps on one machine can use it.
