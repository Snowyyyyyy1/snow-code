# Upstream Sync Playbook

Repeatable workflow for syncing Snow Code (`origin/main`) with `pingdotgg/t3code` (`upstream/main`).

## Policy: Merge, Never Rebase

- Always bring upstream in with `git merge upstream/main --no-edit` from a side worktree.
- Never rebase `origin/main` and never force-push `main`.
- Keep `git config rerere.enabled true` so recurring Snow-vs-upstream conflict hunks replay automatically.
- Do not run repo-wide checks (`vp check`, `vp run -r test`) locally; run `node scripts/snow-fast-check.ts --merge` and let Snow CI run the full 12-shard suite on GitHub. See [snow-ci.md](./snow-ci.md).

## Conflict Ownership

| Area                                                                           | Owner           | Resolution Rule                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------ | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/bots/`, `apps/web` / `apps/mobile` bot UI                     | Snow            | Keep Snow's bot implementation intact. Keep `ComposerBotPicker` and `ComposerBotControl` removed from the chat composer.                                                                                                                                                            |
| `scripts/snow-*`, `.github/workflows/snow-*.yml`, `docs/operations/snow-ci.md` | Snow            | Keep Snow CI, fast-check, land, radar, and OTA/native release tooling.                                                                                                                                                                                                              |
| `scripts/snow-ota-publish.ts`, `ota.snw.moe` config                            | Snow            | Keep Snow's self-hosted Expo OTA pipeline intact.                                                                                                                                                                                                                                   |
| VPS relay (`vpsRelay/`), `iroh-direct`, `hostKeyPin` / one-tap peer pairing    | Snow            | Keep `VpsRelay`, `IrohDirect`, pinned LAN endpoints, and `hostKeyPin` validation when merging `ws.ts`, `DirectEndpoints.ts`, `supervisor.ts`, and mobile pairing files.                                                                                                             |
| Vendor telemetry removal & Snow branding                                       | Snow            | Keep `FeedbackReport.ts` / `FeedbackReport.test.ts` deleted; drop upstream `AnalyticsService`, `agentFeedback`, `managedTelemetryOffMessage`, `primaryRelayTracingAllowedAtom`, `traceLocalHandlerWork`, and `clientAnalyticsProps` args; keep `snw` / `Snow Code` user-doc naming. |
| Core perf (`[NBR]`, zstd, WS ack batching), editor, providers, orchestration   | Upstream        | Prefer upstream's implementation and adapt Snow glue (e.g. `ws.ts` stream composition, `ws.test.ts` mock layers).                                                                                                                                                                   |
| `apps/{web,mobile}/src/i18n/translations/*.json`                               | Upstream + Snow | 3-way JSON merge by key: take upstream additions/updates, keep Snow-only keys, preserve Snow deletions, then run `vp fmt`.                                                                                                                                                          |

## Step-by-Step Sync

1. **Preview before touching the working tree:**

   ```sh
   pnpm run upstream:radar
   # Machine-readable output for scripts or agents:
   pnpm run upstream:radar --json
   ```

   Review the commit breakdown, `merge-tree` conflict list, SQLite migration signal, and mobile native fingerprint signal.

2. **Merge in a side worktree:**

   ```sh
   git fetch upstream main
   git merge upstream/main --no-edit
   ```

   Resolve conflicts using the ownership table above. Verify no conflict markers remain (`git diff --check`) and commit with `git commit --no-edit`.

3. **Report new upstream branding (do not rewrite it):**

   ```sh
   vp run upstream-brand-sync
   ```

   Keep upstream's "T3 Code" text as it arrives. Translated UI shows "Snow Code" at runtime through `packages/shared/src/productNameSubstitution.ts`, which renames catalog text and interpolated values that are exactly `T3 Code`. Comments and contributor docs keep upstream's wording (see the fork section of `AGENTS.md`). Rewriting them only creates conflicts on the next sync.

   The script prints each recognized brand on added lines in tracked files changed since the most recent first-parent merge's first parent, including staged and unstaged changes, and exits 0. It never writes files. For a fast-forward sync, an in-progress merge, or a different sync boundary, pass `--base <pre-sync-commit>`. `--mapping /path/to/approved-mapping.json` changes the suggested replacement in the report; accepted keys are `T3 Code`, `t3.cmd`, `t3.app`, `app.t3.codes` and `t3.codes`.

   Edit by hand only the hits the runtime substitution cannot reach and a user sees: server and CLI output, native code (Swift, Kotlin, widgets), plain strings outside `gt`/`msg`/`<T>`, and `docs/user`. Never rename runtime identities (`~/.snw`, `snw`, `moe.snw.snowcode`, URL schemes, OTA and signing settings). Where "T3 Code" names the other app (the T3 Code import), pass the value through `otherAppName(...)`.

4. **Run fast-check and Snow regression tests:**

   ```sh
   node scripts/snow-fast-check.ts --merge
   pnpm exec vp test run \
     apps/server/src/peer/PeerClientPairing.test.ts \
     apps/mobile/src/features/connection/pairing.test.ts \
     apps/mobile/src/features/connection/ConnectionsNewRouteScreen.test.tsx \
     scripts/snow-upstream-radar.test.ts \
     scripts/snow-ota-publish.test.ts
   ```

   If `snow-fast-check --merge` reports a type error in a package that owns a merged file, fix it, amend the merge commit, and re-run.

5. **Fast-forward `origin/main`:**

   ```sh
   git fetch origin main
   sha=$(git rev-parse HEAD)
   git merge-base --is-ancestor origin/main "$sha"
   git push origin "${sha}:refs/heads/main"
   ```

   Always quote `"${sha}:refs/heads/main"` in zsh so `:r` is not parsed as a history modifier.

## Rollout Checklist (Server & Mobile)

Use the two rollout signals printed by `pnpm run upstream:radar`:

- **SQLite migrations (`apps/server/src/persistence/Migrations/`):**
  - **None:** MacBook and Mac mini servers can upgrade independently.
  - **Present:** Upgrade MacBook and Mac mini servers together so both run the same schema version.
- **Mobile iOS / Android (`apps/mobile/fingerprint.config.js` inputs):**
  - **`OTA OK` (JS/TS-only changes):** Push a ~30s OTA bundle to `ota.snw.moe`:
    ```sh
    pnpm run mobile:ota:publish
    ```
  - **`NATIVE IPA/APK REBUILD REQUIRED` (touched `apps/mobile/modules/`, `apps/mobile/plugins/`, `apps/mobile/app.config.ts`, `apps/mobile/package.json`, `native/iroh-direct/`, or `native/apple-speech/`):** Expo's `runtimeVersion` fingerprint changes, so existing binaries will not accept an OTA. Build a new native binary via `snow-release.yml` or locally / on Mac mini:
    ```sh
    pnpm run release:native -- --platform ios --host local --tag snw-vX.Y.Z --upload
    ```
