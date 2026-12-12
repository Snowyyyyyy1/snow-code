# CLI reference (`snw`)

The `snw` command runs and manages Snow Code servers, background services, remote access, threads, workflows, and diagnostics. Run `snw --help` or `t3 <command> --help` for full flags.

See [Install Snow Code](./install.md#command-line) for installation (`curl -fsSL https://t3.codes/install.sh | sh`, `irm https://t3.codes/install.ps1 | iex`, or `npx @snowyy/snw@latest`).

## Running and connecting

| Command                   | Description                                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `t3 [path]` / `snw start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `snw serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `snw app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                 |
| `snw up`                  | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `snw connect`             | Manage T3 Connect (`snw connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                    |
| `snw status`              | Show how other devices can reach this host (`--json`).                                                                           |
| `snw pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command                | Description                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snw service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `snw update [version]` | Update `snw` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                   |
| `snw install`          | Install this version as the `snw` command. To install the background service, run `snw service install`.                                            |
| `snw uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.t3/userdata` and `service.env`).                                        |

## Threads, projects, and workflows

| Command        | Description                                                                                                                                                                                                                |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snw thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `snw project`  | Manage projects on the host (e.g. `snw project add <path> --track <folder>`).                                                                                                                                              |
| `snw workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                     |

## Environments, auth, themes, and policy

| Command           | Description                                                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snw environment` | Name this environment on every device (`snw environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `snw auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                 |
| `snw theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                    |
| `snw policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                              |

## Diagnostics and maintenance

| Command             | Description                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| `snw doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `snw browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `snw trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `snw triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the T3 triage playbook.                    |
