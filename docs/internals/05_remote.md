# Remote architecture

Each connection joins a client to one environment over HTTP and WebSocket. Direct access, Tailscale,
SSH, and T3 Connect change how the client reaches the server; they do not introduce a different
execution model.

## Identity is independent of the route

- An environment keeps its ID across restarts and endpoint changes. Repository identity can
  correlate clones across environments (preferring `upstream` for PR features, grouping forks by
  `origin`), but work never silently crosses environments.
- [Environment ID initialization](../../apps/server/src/environment/ServerEnvironment.ts) publishes
  atomically and retains repair state so concurrent initializers choose the same winner; do not
  sweep that recovery state as temp cleanup.
- **Routes are untrusted hints.** Only the connecting client can prove reachability. Never fall back
  to loopback when a shareable endpoint is unavailable (loopback names the client's own machine).
  Verify a direct or learned route answers as the expected environment before sending credentials,
  and never let a token paired over HTTPS downgrade to plain HTTP. A learned HTTPS route that the
  host reports with a host key pin counts only on a device whose pins cover one host and port
  (the mobile apps; desktop Chromium pins a whole hostname, so it never learns one). The pin
  arrives over the authenticated live session, and it must match a pin the user paired (the
  session's own or a saved route's): one environment has one key, and a client never trusts a key
  on first sight. With no paired pin, no pinned address is learned. The VPS relay's LAN listener
  is reached this way, so a self-signed LAN address carries the same identity as the relay route.
- **A relay address is learned only under the E2EE key.** The host's relay status carries its
  current relay address, and a client learns it as a route that borrows a paired credential only
  when that credential's route holds an E2EE key, which the learned route then uses too. The
  relay's TLS proves the VPS (and its CA), never the host, so a credential without E2EE never goes
  there. Before a relay settings change closes the old link, the host announces the new address
  for a few seconds, so clients on the old relay learn where to follow it
  ([`VpsRelay.ts`](../../apps/server/src/vpsRelay/VpsRelay.ts)). A paired HTTPS address on its own
  port that stops answering, or answers with another host key, while the same name answers on the
  default port is `route_moved`: blocked, never retried or rewritten, and the user pairs again there, through a full-access link
  when one exists ([`driver.ts`](../../packages/client-runtime/src/connection/driver.ts)).
- **`--lan` (`privateNetworkOnly`) limits the direct port, not the relay.** A background service runs
  in this mode by default. The relay is a separate entry the user turned on, as T3 Connect is
  beside `--lan`, so its connections are served and still need a credential. A managed policy that
  excludes remote clients is what keeps the relay off.
- Pull request routing trust covers the saved route set: adding or changing a route revokes trust;
  reordering does not.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's agents work in another
by signing in to the target's `/mcp` as an ordinary OAuth client (`t3code-peer-link`). The receiving
side lists and revokes it in Sharing & access like any other session, and owns its expiry/renewal.

- **Mode ceilings always narrow.** Forwarded calls carry the calling agent's modes in
  `T3-Mode-Limit`, which the receiving `/mcp` can only intersect downward with the link's approved
  access.
- **Non-full-access links are fenced by `linkOrigin`.** Threads launched by a peer link (and their
  derived forks, subagents, and spawned threads) carry an immutable `linkOrigin` stamp enforced in
  shared access rules ([`mcp/linkOrigin.ts`](../../apps/server/src/mcp/linkOrigin.ts)). Below full
  access, linked work can mutate only threads with the same origin, cannot touch projects, settings,
  scheduled tasks, or further links, and skips project setup scripts and worktree layout commands
  (in a project that declares a layout, a worktree launch or handoff for such a thread fails;
  restoring a missing folder brings back plain checkouts). Full-access links are not fenced because
  their agents already run as the receiving OS user. Being unfenced only answers who asked: a
  layout command still runs only with a person's approval of its text, and for an agent only from
  a thread in Full access, both checked in
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) at every run.
- **Namespace idempotency keys.** All callers on the linking side share one session on the receiving
  side, so idempotency keys must be hashed with the caller's namespace before forwarding.
- **Clients read linked threads as standard thread streams.**
  [`PeerThreadRelay`](../../apps/server/src/peer/PeerThreadRelay.ts) proxies the same stream format
  read-only so there is no second transcript schema to maintain.

## Hosted web is a client

The hosted web app stores its connection catalog in the browser and connects directly to each
environment without proxying traffic. A [hosted pairing URL](../../apps/web/src/hostedPairing.ts)
puts the backend target in the query and the pairing secret in the URL fragment so the secret never
reaches the hosted origin, then strips it from history.

## Desktop previews tunnel loopback

A desktop webview for a remote environment keeps `localhost` URLs and tunnels loopback connections
through the environment's own origin. Direct connections use `/api/preview/tunnel`.
On E2EE routes the desktop uses `/_e2ee/v1/preview`. A media ticket can be reused, but each
connection needs fresh keys. The renderer passes the ticket and per-connection keys to desktop
main. It keeps the device key.
The first encrypted frame carries the ticket and port. The server checks the device binding,
session and terminal scope before dialling. Only an authenticated refusal proves a remote
port is closed. A failed handshake cannot establish whether the machines share loopback.

- **Fixed SOCKS5 proxy, not PAC.** Chromium ignores PAC scripts for loopback hosts. Use a fixed
  proxy that routes only loopback through the tunnel (excluding link-local addresses) and never
  falls back directly—a failed or disabled tunnel must error rather than silently load the
  reviewer's own localhost.
- **Media tickets and local-owner check.** Desktop main holds no environment credentials, so the
  renderer supplies a media ticket per connection (also tracking route switches). Because Chromium
  cannot authenticate to SOCKS5 and a forwarded port is a plain local port, on Linux and macOS both
  listeners serve only connections the system attributes to the current OS user (`/proc/net/tcp`
  on Linux, `lsof` on macOS), and a connection whose owner cannot be read is refused. On Windows
  the listeners do not check the owner.

## The VPS relay link is a mux, not a pool

[`infra/vps-relay`](../../infra/vps-relay/README.md) is an L7 blind relay (with optional standalone
TLS passthrough) that carries client traffic to a host with no open port. The frame contract is
[`vpsRelay.ts`](../../packages/contracts/src/vpsRelay.ts); both ends run the one implementation in
[`relayMux.ts`](../../packages/shared/src/relayMux.ts).

- **L7 blind HTTP/WS relay + app-layer E2EE.** Behind nginx (`nginx/snow-relay-http.conf` inside
  `http {}`), nginx terminates outer Let's Encrypt TLS 1.3 on port 443 and proxies raw HTTP/1.1 +
  WebSocket connections to `listen.httpPort` (`127.0.0.1:28444`). The relay routes each connection
  by its first request's `Host` header onto a `mode: "raw-http"` mux stream; upstream keepalive
  must stay disabled on nginx so one TCP connection never crosses hosts. Application payloads remain
  end-to-end encrypted (`X25519 + ML-KEM-768 + PSK` / `AES-256-GCM`) inside `POST /_e2ee/v1/http`,
  `GET /ws?e2ee=1`, `GET /_e2ee/v1/preview` and `GET /_e2ee/v1/socket`, so nginx and the relay
  stay blind to plaintext while existing nginx sites on port 443 stay untouched.
- **Plaintext WebSocket routes ride the socket gateway, not their own E2EE.** Over the relay the
  host refuses every other upgrade with `426`. Stream routes (remote browser, device hub, voice)
  were built for plaintext, so [`e2eeSocketGateway.ts`](../../apps/server/src/e2ee/e2eeSocketGateway.ts)
  takes the route path, ticket included, from the first encrypted frame and replays the upgrade
  into the same HTTP server, on a socket that carries the outer connection's addresses. Routing,
  ticket auth and scopes stay those of a direct connection. It opens only those stream routes:
  RPC and the preview tunnel have their own encrypted endpoints, and the request line never comes
  from the relay-controlled `Host` header.
  The cost sits on the client: a new socket must open through `E2eeWebSocket` (or
  `openDeviceHubSocket`), and its HTTP and SSE through `e2eeFetch`, or it fails only over the relay.
- **The relay opens the stream, so there is no demand round trip.** The old pool made a client wait
  for the host to dial a spare connection whenever the pool ran dry. A mux host keeps one or two
  links and the relay sends SYN plus the initial client bytes at once. The legacy pool stays for old
  hosts and old relays; a host falls back only when the relay answers `400` to the upgrade, never on
  `401` or `503`.
- **The receive window must grow.** A fixed 256 KiB window moves 256 KiB per round trip per
  stream: 0.9 MiB/s at 150 ms, against about 10 MiB/s over 16 MiB with doubling up to 4 MiB
  (`scripts/bench-window.ts`). The window grows only
  when updates arrive faster than the round trip, and a per-link budget (32 MiB) stops the growth.
  It does not cap what a full link can hold: 256 streams start with 256 KiB each, so 64 MiB of
  received bytes can sit in memory at once. A payload that is a small part of its read chunk is
  copied out of it, so a buffered byte never pins more than about two bytes of memory.
- **Control frames skip credit.** PING, PONG, DRAIN and WINDOW_UPDATE never wait for window, and a
  link stops writing while its socket is full. A stalled stream therefore delays neither another
  stream nor the PING that detects a dead link. Nothing else limits them, so the queue of control
  frames is bounded by count, not bytes, because each frame also costs an object. A peer that
  floods PINGs and never reads the PONGs loses its link.
- **Loopback isolation for the L7 listener.** `listen.httpPort` (`127.0.0.1:28444`) trusts
  `X-Real-IP` / `X-Forwarded-For` for client address logging and expects nginx in front, so it must
  stay published on loopback only. The host-agent and webhook TLS listener (`listen.port`, default
  `8443` behind nginx) stays separate on TLS 1.3 with the relay's public CA certificate.

## Access and process ownership are separate

- Tailscale supplies an endpoint for normal pairing; auth remains the environment's responsibility.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops a remote server only if the launcher started
  it; a server discovered already running must survive client disconnect.
- Remote servers outlive client releases. Clients negotiate features via advertised capabilities
  rather than assuming version parity. Process replacement uses the
  [update protocol](./07_server-updates.md).

## Direct (P2P) connections

A host can offer a `p2p` route over [iroh](https://github.com/n0-computer/iroh): QUIC between the
app and the host, hole punched through a self-hosted relay
([infra/iroh-relay](../../infra/iroh-relay/README.md)), relayed until a direct path works. It ranks
after LAN, Tailscale and VPN and before public addresses and relays. Web clients never get it.

- **Off by default, and a server setting.** Turning it on binds UDP sockets and holds a relay
  connection, so a host does neither until its owner enables it in Settings → Access. Private-network
  mode and a managed policy that bars remote clients keep it off. No n0 relay, DNS discovery or
  port mapping is ever contacted: the relay comes from settings, and the crate builds without
  `portmapper`.
- **A sidecar, not a native addon.** [`native/iroh-direct`](../../native/iroh-direct) builds
  `t3-iroh`, which the server and the desktop main process run as a child over stdio JSON lines,
  like the resource monitor. A crash or a leaked socket stays in that process, and Electron and Node
  ABI changes never rebuild it. Mobile links the same crate as a library through a small C ABI
  (JNI on Android) whose forwarder state the app polls, so no callback crosses the boundary.
  `apps/mobile/modules/t3-iroh/scripts/build-iroh.sh` builds it; release builds run it, and a
  build without it reports the module unavailable, so the app never offers the route.
- **Streams arrive tagged, never on loopback.** The host sidecar bridges each QUIC stream to a
  private socket (0600) the server listens on, and the server tags those connections
  (`RelayRoute` kind `p2p`) before HTTP sees them. A forwarded request therefore cannot pass
  loopback or `X-Forwarded-For` trust; it authenticates with the client's bearer like any remote
  request.
- **The node id is the pin, learned over an authenticated channel.** Apps take the host's node id
  and relays from the server config of a route that authenticates the host: https (CA or host key
  pin, which includes a VPS relay route), Tailscale (a host inside the tailnet: a `*.ts.net` name,
  `100.64.0.0/10` or `fd7a:115c:a1e0::/48`, because the `tailscale` label itself is data a plain
  http report could set), SSH, or an iroh route. They never take it over any other plain http
  route, and such a session can neither set nor replace it, because the pin guards every later
  direct connection. T3 Connect routes hold no credential on the device, so they learn
  nothing. Apps dial only that node id, and QUIC's TLS proves the key, so the relay is untrusted
  transport. The route borrows the credential of the route it was learned over and goes away with
  it, or when the host turns direct connections off. Pairing does not carry the node id.
- **Rotating the node id.** The key lives in `<stateDir>/iroh/secret.key`. Deleting it while the
  server is stopped gives the host a new node id. Apps that also have another route learn the new
  one on their next connection over it; an app whose only route is `p2p` cannot, and must be
  paired again. The relay token rotates the same way: apps that reach the host another way
  receive it with the status.
- **The relay token is not a key to the host.** It admits a client to the relay. Anyone who knows
  the node id can try to reach the host, and only its bearer auth stops them. The server still
  sends the token only to sessions that may operate the host, because read-only sessions (guest
  links) have no use for a direct route. The settings redact it the same way.
- **The loopback forwarder serves requests that name it.** Its first request on each connection
  must carry `Host: 127.0.0.1:<port>`, which stops a web page that rebinds its own name to
  loopback. Any other app on the same device can still connect to the port, as it can to any
  loopback listener, and then needs the host's bearer to get anywhere. A per-start path token
  would add little beyond that.
- **No third-party DNS.** The relay's name is looked up with the system resolver alone. iroh's
  default falls back to public resolvers, and the sidecar turns that off, so the relay's name
  never reaches Cloudflare, Google or Quad9. Behind a proxy that answers DNS with fake IPs
  (Clash or Surge Fake-IP), set the relay's IP address in settings: it answers every lookup of the
  relay's name.
- **Mobile surfaces.** `apps/mobile` links the library. `apps/mobile-nitro` offers no iroh
  transport on purpose: it never shows a `p2p` route and keeps its existing routes, which is the
  smaller change until that client needs the speedup.
- **Panics.** The sidecar aborts on a panic and its parent restarts it. The mobile library builds
  with the `mobile` profile, which unwinds, and every FFI entry point catches a panic, so a bug
  ends the direct route and not the app.
- **Warm in the background, fall back fast.** The desktop and mobile apps run one forwarder per host on loopback.
  A route check gives it 800 ms to have a QUIC connection up; otherwise the route counts as silent
  and the driver moves on after its usual head start. The forwarder keeps dialing, so a later
  better-route check can switch to it, and it exits after two idle minutes.

## The relay leg can run on QUIC

A host and a VPS relay can talk over one QUIC connection beside the TCP link. The relay opens one
stream per client, and each stream carries what a `snow-relay-mux/1` stream carries: the assignment
JSON, then the client's TLS bytes. Clients still reach the relay over TCP and check the host key
pin as before, so no client changes. It is off by default: the relay needs `"quic": { "enabled": true }`.
A relay that runs the sidecar offers QUIC in the headers of the `101` it answers a host with, so the
host has no switch of its own: no offer means no dial, and a withdrawn offer stops the sidecar.
The offer lives in the handshake the host already makes, so an old relay and an old host need no
negotiation to keep working together. Measurements, tuning and the reasons for
BBR are in [relay-quic.md](../operations/06_relay-quic.md).

- **A Rust sidecar, not a Node addon.** Node has no QUIC module. A native addon would need a
  prebuild per Node ABI and target for Electron, the CLI's single executable and the relay image
  alike; [`native/relay-quic`](../../native/relay-quic) is one executable per target. Each side
  spawns it and writes its configuration as one JSON line on stdin. The sidecar exits when stdin
  closes, so a crashed server leaves no orphan. Both sides restart a sidecar that dies, and
  `isUp` is false until the new process reports the host.
- **The host's server reports network switches and wakes.** Node has no event for either, so
  [`networkWatch.ts`](../../apps/server/src/vpsRelay/networkWatch.ts) polls the interface list and
  treats a late timer as a wake. A report writes `network-changed` to the sidecar's stdin: the
  sidecar rebinds its UDP socket and redials without backoff. The TCP link pings each mux link and
  drops one that stays silent for 5 s, instead of waiting for the 15 s dead timer. Failures counted
  before a report do not delay the next dial. Reports are spaced, so a flapping interface cannot
  start a redial storm.
- **QUIC never replaces the TCP link.** The relay asks `isUp(host)` for each new client and falls
  back to TCP (`pickLink` mux, else a pooled idle stream, else the wait queue) when the sidecar
  refuses. A closing relay drops the client before it considers QUIC. A host is offline only with
  no control socket, no mux link and no live QUIC connection. Open streams never move; they end
  with their QUIC connection and the client reconnects. A drain waits for open QUIC streams like
  it waits for mux links.
- **Silent UDP needs its own detector.** quinn reports a dead peer only at its idle timeout. The
  relay samples the UDP receive count and stops using a host that has been silent for 2.5
  keep-alive intervals. Change the keep-alive and the threshold together.
- **Unauthenticated UDP is bounded before any state exists.** The relay answers an unvalidated
  address with a Retry, caps handshakes in flight, and rate-limits the rejection log.
- **The relay leg gives up post-quantum key exchange.** rustls with the `ring` provider has no
  ML-KEM, so this leg negotiates a classical group. The client-to-host TLS inside the stream is
  unchanged and keeps its own negotiation.
- **Trust matches the TCP link.** The sidecar trusts Mozilla's roots plus `NODE_EXTRA_CA_CERTS`,
  or only the configured CA, as Node does. It must not read the operating system's store, which can
  hold roots Node would reject.
- **The tunnel socket needs its own error listener.** A write to a stream whose far end is gone
  raises EPIPE on the unix socket, and nothing else listens once piping starts. Without the
  listener one failed stream ends the relay process.
