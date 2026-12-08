<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/prod/app-icon.icon/Assets/text.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/prod/logo.svg" />
    <img src="./assets/prod/logo.svg" width="76" height="76" alt="Snow Code" />
  </picture>
</p>

<h1 align="center">Snow Code</h1>

<p align="center">
  A local-first GUI for coding agents across desktop, web, and mobile.<br />
  Your agents stay on your machines. Your devices connect end-to-end.
</p>

<p align="center">
  <a href="#what-sets-snow-code-apart">Capabilities</a> &nbsp;&middot;&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;&middot;&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;&middot;&nbsp;
  <a href="#repository-layout">Repository</a> &nbsp;&middot;&nbsp;
  <a href="./docs/README.md">Docs</a>
</p>

> [!NOTE]
> **Unofficial fork.** Snow Code is a personal fork built from the [T3 Code](https://github.com/pingdotgg/t3code) source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. All telemetry and analytics reporting are removed. Some internal identifiers and copy still carry upstream names while renaming continues.

## What sets Snow Code apart

### Multi-agent orchestration and persistent bots

Snow Code wraps the coding agents already installed on your host, including Claude Code, Codex, Google Antigravity, Grok Build, Cursor, OpenCode, Kiro, Pi, Muse Code, `fx`, and any [ACP Registry](./docs/user/providers-acp.md) agent. Each task runs in its own thread on the main checkout or inside an isolated Git worktree. You can switch providers or models mid-thread and delegate parallel work to subagents without losing context.

Personal bots (`apps/server/src/bots/`) bind an identity (`bot:<id>`) to threads instead of tying you to one harness. Each bot keeps its own workspace, persona, long-term rules, searchable Markdown memory (`MEMORY.md` and `BotRecall`), ordered fallback model chain, per-tool permission rules, scheduled and webhook tasks, a Telegram channel bridge, and cross-host migration. Design notes live in [docs/snow/bot-design.md](./docs/snow/bot-design.md).

### Post-quantum E2EE and linked environments

Remote connections negotiate an application-layer `v2-pq` hybrid handshake that mixes `X25519`, `ML-KEM-768`, and an out-of-band 256-bit pairing secret carried in the URL `#ek` fragment. Because clients never transmit URL fragments over HTTP, the relay never sees the pairing secret. Sessions encrypt both HTTP (`POST /_e2ee/v1/http`) and WebSocket (`GET /ws?e2ee=1`) traffic with `AES-256-GCM`. Chat, media, file uploads, HTML renders, and voice all travel inside the encrypted tunnel with fail-closed guards and native Apple CryptoKit acceleration on iOS.

The self-hosted L7 blind relay ([infra/vps-relay](./infra/vps-relay/README.md)) forwards ciphertext without holding host keys, supports multiplexed TCP (`snow-relay-mux/1`) and an optional Rust QUIC sidecar (`native/relay-quic`), and queues third-party webhooks in SQLite while a host is offline. Linked environments (`apps/server/src/peer/`) connect multiple Snow Code hosts over the same E2EE HTTP tunnel so agents can delegate or hand off threads across machines.

### Native desktop, web, and iOS clients

The Electron desktop app (with macOS Developer ID signing and notarization), the web UI, and the React Native mobile clients (`apps/mobile`, `apps/mobile-nitro`) share one connection supervisor and state layer in `packages/client-runtime`. Desktop bundles the server for local work; headless machines run the `snw` CLI from `apps/server`.

The self-hosted push gateway ([infra/push-gateway](./infra/push-gateway/README.md)) signs APNs HTTP/2 requests with your own `.p8` key. It delivers push alerts and iOS Live Activities to Dynamic Island and the Lock Screen with rendered bot avatars, the Snow Code snowflake mark, card deduplication, and native lock-screen `updateToken` reporting. Mobile JS bundles ship over the air with RSA-SHA256 Expo Updates code signing (`pnpm run mobile:ota:publish`).

### Today outline, built-in browser, and live devices

[Today](./docs/user/todos.md) is a server-synced daily outliner where new lines start as plain notes and `Cmd+Enter` cycles note, to-do, and done. It supports keyboard-first editing, horizontal indent dragging, zoom-in, undo history, `@` thread mentions, turning any to-do into a tracked thread, an editable pinned sidebar, and a continuous multi-day history stream.

Beside any thread, the [built-in browser](./docs/user/browser.md) lets both you and agents (`preview_*`) inspect local dev servers, pick and annotate elements, import signed-in cookies, and record flows. The [Devices](./docs/user/devices.md) panel streams local or SSH-hosted iOS Simulators, Android Emulators, and physical Android devices with agent control via `device_*` and `agent-device`.

## Architecture

```mermaid
flowchart LR
  subgraph Clients["Clients"]
    clients["Desktop, Web, iOS, Android"]
    ios["iOS Dynamic Island and Lock Screen"]
  end

  subgraph Edge["Self-hosted Edge"]
    relay["L7 Blind Relay (infra/vps-relay)"]
    push["Push Gateway (infra/push-gateway)"]
  end

  subgraph Hosts["Your Machines (apps/server)"]
    primary["Primary Host (Orchestrator, Bots, Today, Agents)"]
    peer["Linked Host (Peer Environment)"]
  end

  clients -->|"v2-pq E2EE (X25519 + ML-KEM-768 + AES-256-GCM)"| relay
  relay -->|"Outbound mux / QUIC (ciphertext)"| primary
  clients -.->|"Direct LAN or Tailscale"| primary
  primary <-->|"Linked Environments (E2EE HTTP)"| peer
  primary -->|"Alert and Live Activity state"| push
  push -->|"APNs HTTP/2"| ios
```

- **Execution stays on the host.** `apps/server` owns provider processes, terminals, Git worktrees, hidden-ref checkpoints, SQLite state (`statev2.sqlite`), and project files. Clients never substitute local machine state for the environment's.
- **Zero-knowledge relay.** The VPS relay sees routing metadata and ciphertext only. Host secrets, pairing `#ek` secrets, and session keys never leave your devices.
- **Event-sourced orchestration.** `Orchestrator` decides events without I/O, `EventSink` commits projections and outbox effects in one SQLite transaction, and `EffectWorker` runs provider and checkpoint side effects after commit.

## Quick start

Snow Code does not publish prebuilt installers here; run it from source.

Install [Vite+](https://viteplus.dev/guide/) (`vp` manages the pinned Node `26.14.0` and `pnpm@12.26.0` from `package.json`), and make sure at least one coding agent CLI (such as `claude` or `codex`) is installed and signed in on your machine. Rust is optional and builds `native/resource-monitor` and `native/relay-quic` when present.

```sh
git clone https://github.com/Snowyyyyyy1/snow-code.git
cd snow-code
vp i
vp run dev
```

Open the pairing URL printed by `[dev-runner]` in your browser.

| Command                                  | Purpose                                                                 |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| `vp run dev`                             | Start the server and web UI together (`--share` exposes over Tailscale) |
| `vp run dev:desktop`                     | Launch the Electron desktop app in development                          |
| `vp run mobile:install ios`              | Install the matching iOS dev client before running `vp run dev:client`  |
| `vp run dist:desktop:dmg`                | Build an unsigned macOS `.dmg` into `release/`                          |
| `vp run build:relay-quic`                | Build the optional Rust QUIC sidecar for `infra/vps-relay`              |
| `node scripts/snow-fast-check.ts --gate` | Run the local format, lint, typecheck, and targeted test gate           |

See [Development and local builds](./docs/operations/00_development.md) for Linux/Windows build prerequisites and [apps/mobile/README.md](./apps/mobile/README.md) for iOS and Android workflows.

## Repository layout

| Path                      | Responsibility                                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `apps/server`             | Node HTTP/WebSocket server, `snw` CLI, event-sourced orchestrator, bots, E2EE terminator, peer links |
| `apps/web`                | React and Vite web interface (also hosted inside Electron)                                           |
| `apps/desktop`            | Electron shell, IPC, macOS signing/notarization, bundled server runner                               |
| `apps/mobile`             | Expo and React Native client for iOS and Android (CryptoKit E2EE, Live Activity)                     |
| `apps/mobile-nitro`       | Nitro UI mobile client and native Swift/Kotlin modules                                               |
| `packages/client-runtime` | Shared connection supervisor, E2EE transport, and domain state across clients                        |
| `packages/contracts`      | Effect Schema wire contracts shared by clients, servers, relay, and push gateway                     |
| `packages/shared`         | Shared runtime utilities including the `v2-pq` E2EE protocol core (`src/e2ee/`)                      |
| `packages/provider-*`     | Provider adapters (`acp`, `acp-registry`, `cursor`, `opencode`, `kiro`, `pi`, `muse`, `fx`)          |
| `infra/vps-relay`         | Self-hosted L7 blind relay, TCP mux, QUIC sidecar integration, and offline webhook inbox             |
| `infra/push-gateway`      | Self-hosted APNs alert and iOS Live Activity gateway                                                 |
| `native/`                 | Rust and native helpers (`relay-quic`, `resource-monitor`, `apple-speech`, `iroh-direct`)            |
| `docs/`                   | User guides, internal architecture docs, runbooks, and Snow Code design notes                        |

## Documentation

- [Documentation index](./docs/README.md) and [User guide](./docs/user/README.md)
- [Architecture overview](./docs/internals/01_architecture.md)
- [Development and local builds](./docs/operations/00_development.md)
- [Self-hosted relay guide](./docs/user/self-hosted-relay.md) and [VPS relay protocol](./infra/vps-relay/README.md)
- [Push gateway setup](./infra/push-gateway/README.md)
- [Snow CI and landing workflow](./docs/operations/snow-ci.md)

## Credits and licensing

Snow Code is built on [T3 Code](https://github.com/pingdotgg/t3code) by T3 Tools, Inc.

- **Source code.** Licensed under the [MIT License](./LICENSE), matching upstream.
- **Snow Code brand and original artwork.** The Snow Code name, `snw` identifier, six-pointed snowflake mark, and original visual assets are All Rights Reserved and excluded from the MIT license. See [BRAND_AND_ASSETS_LICENSE.md](./BRAND_AND_ASSETS_LICENSE.md).
- **Upstream trademarks.** The MIT license does not grant rights to T3 Tools, Inc. trademarks, wordmarks, or remaining upstream assets. See [TRADEMARK.md](./TRADEMARK.md).
