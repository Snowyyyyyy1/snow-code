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
  and never let a token paired over HTTPS downgrade to plain HTTP.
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
through `/api/preview/tunnel` on the environment's own origin:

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

## Access and process ownership are separate

- Tailscale supplies an endpoint for normal pairing; auth remains the environment's responsibility.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops a remote server only if the launcher started
  it; a server discovered already running must survive client disconnect.
- Remote servers outlive client releases. Clients negotiate features via advertised capabilities
  rather than assuming version parity. Process replacement uses the
  [update protocol](./07_server-updates.md).

## The relay leg can run on QUIC

A host and a VPS relay can talk over one QUIC connection instead of the TCP mux link. The relay opens
one stream per client, and each stream carries what a `snow-relay-mux/1` stream carries: the
assignment JSON, then the client's TLS bytes. Clients still reach the relay over TCP and check the
host key pin as before, so no client changes. It is off by default: the host needs the `relay_quic`
feature flag and the relay needs `"quic": { "enabled": true }`.

- **A Rust sidecar, not a Node addon.** Node 26.14 has no QUIC module, even behind
  `--experimental-quic`. A native addon would need a prebuild per Node ABI and target for Electron, the CLI's single executable and
  the relay image alike;
  [`native/relay-quic`](../../native/relay-quic) is one executable per target. Each side spawns it,
  writes its configuration as one JSON line on stdin, and the sidecar exits when stdin closes, so a
  crashed server leaves no orphan. Bytes cross a unix socket. A sidecar that cannot start leaves the
  TCP link as it was.
- **Fallback happens per new client.** The relay asks `isUp(host)` before each client and falls
  back to the TCP pool when the sidecar refuses the stream. Open streams never move; they end with
  their QUIC connection and the client reconnects.
- **Silent UDP needs its own detector.** quinn reports a dead peer only at the idle timeout (8 s).
  The relay samples the UDP receive count every 100 ms and treats a host as down after 3.5 s
  (1.75 × the 2 s keep-alive). Change the keep-alive and this threshold together.
- **Migration is tested by rebinding the local port.** A change of source address has not been
  tested; expect recovery through the idle timeout and a redial.
- **Congestion control is BBR.** `tc netem` at 150 ms RTT and 100 Mbit with uniform random loss,
  one 32 MiB transfer over a model of the TCP mux (TLS 1.3 and yamux on one connection) against
  quinn:

  | loss | TCP mux                | QUIC CUBIC     | QUIC BBR  |
  | ---- | ---------------------- | -------------- | --------- |
  | 0%   | 54 Mbit/s              | 64 Mbit/s      | 62 Mbit/s |
  | 1%   | 1.6 (not done in 60 s) | 3.7 (not done) | 54        |
  | 5%   | 0.4 (not done)         | 0.8 (not done) | 53        |

  QUIC alone does not fix loss: CUBIC collapses almost like TCP. BBR is what holds throughput. Linux
  TCP with BBR was not measured; macOS cannot use it, and hosts are macOS machines. Where QUIC is
  not better: at 0% loss it opens a stream on a warm connection in the same round trip as TCP, CUBIC
  queues more (probe latency 726 ms against 375 ms on TCP while a bulk transfer runs), and the
  handshake tail under loss is as long as TCP's (p99 about 1.5 s). Where it is: a new connection
  needs 2 round trips instead of 3, and at 2% loss a small request on a quiet link takes 161 ms at
  the median against 320 ms, because one lost segment stalls every stream on a TCP connection.

- **The relay leg gives up post-quantum key exchange.** rustls with the `ring` provider has no
  ML-KEM, so this leg negotiates a classical group. The client-to-host TLS inside the stream is
  unchanged and keeps its own negotiation.
