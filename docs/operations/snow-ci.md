# Snow CI

Snow Code is public, so GitHub-hosted runners cost nothing. The full suite runs there. Local work runs only a fast check.

| Who                     | Runs                                                                                                          | When                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| You or an agent         | `pnpm run land` (`snow-fast-check --gate` + fast-forward push to `main`, ~2–5 s locally)                      | Every normal landing onto `main`           |
| Snow CI (`snow-ci.yml`) | Single-runner `Fast Check` on feature branches (~30–60 s); full balanced 12-shard suite on `main` / `sync/**` | Async safety net on `main`; PRs / branches |
| `snow-ci-image.yml`     | Pre-baked GHCR base image (`ghcr.io/snowyyyyyy1/snow-ci-base`)                                                | On toolchain / Dockerfile changes          |
| `snow-release.yml`      | Desktop, mobile and CLI packages                                                                              | Releases only                              |

Upstream's workflows, actions and scripts under `.github/` stay identical to upstream so syncs do not conflict on them. They need Blacksmith runners and T3 secrets, so keep each one disabled in this repository's Actions settings (`gh workflow disable <file> -R Snowyyyyyy1/snow-code`); a new upstream workflow arrives enabled and needs the same step. Put fork changes in `snow-*` files. Two shared parts still carry fork edits that Snow CI relies on: `actions/setup-ci-deps` (frozen, offline install) and `scripts/ci-changes.cjs` (Rust job for `iroh-direct`, `relay-quic` and `infra/vps-relay`). Do not run `vp run check:changed` locally before a push. It takes about 25 minutes on one Mac, and Snow CI covers it.

## The fast check

```sh
node scripts/snow-fast-check.ts            # changes since the closest merge base with a remote main
node scripts/snow-fast-check.ts <ref>      # changes since the merge base with <ref>
node scripts/snow-fast-check.ts --merge    # only what a merge changed beyond both parents
node scripts/snow-fast-check.ts --gate     # strict local landing gate (fails on any DEFERRED step; checks i18n when UI/translations changed)
pnpm run land                              # verify clean FF ancestry + run --gate (~2-5 s) + push to origin/main
pnpm run land -- --dry-run                 # run precheck + local gate without pushing
```

It formats and lints the changed files. It checks generated GraphQL when its sources changed. It typechecks the packages that own a changed file, but not their dependents. It runs at most 15 test files beside the changed files. At most 3 steps run at once, because other sessions share the machine.

The whole run has a 120 s wall budget. A step still running at the budget is stopped and reported `DEFERRED → CI`, with exit code 0. A deferred step is unchecked, not passed. The summary ends with what Snow CI will cover for the change.

`--merge` uses `git diff-tree -c` on a merge commit, so it lists conflict resolutions and fork-side edits, not upstream's own changes. Before the merge is committed, it lists unmerged files and files whose index differs from both `HEAD` and `MERGE_HEAD`.

## Which jobs run

The `changes` job maps the diff to jobs with `.github/scripts/snow-ci-plan.cjs` (layered on upstream's `.github/scripts/ci-changes.cjs`).

- **Scoped feature/fix branches and inert docs-only `main` pushes (`fast_path=true`)**: run one merged `Fast Check` job (`node scripts/snow-fast-check.ts --ci`) so the branch pays `Checkout + Setup Vite+` once instead of fanning out 14+ runners. Rust and mobile native static checks still run whenever their paths change.
- **`main` code pushes, `sync/**`, `workflow_dispatch`, and core/infra/desktop-launch edits (`fast_path=false`)**: fail open to the full JS/TS suite with fine-grained gating (`Rust` and `Mobile Native` run only when their paths change; `i18n:check`, GraphQL codegen, Electron, and `build-exe` run only when affected), **3 mobile test shards**, **2 client-runtime shards**, a dedicated **oxlint-plugin** job, and **12 weighted server shards** balanced from real measured durations in `apps/server/src/testUtils/shardWeights.json`.

`Snow Check` aggregates every mode (fast-path or full) and fails if any job fails, is cancelled, or skips unexpectedly.

There is no Release Smoke job: upstream's `release.yml` and `scripts/release-smoke.ts` stay in the tree but do not run here (`snow-release.yml` is the release path).

Only pushes to `main` and `sync/**` save caches: the Vite+ task cache, the Vitest module cache, the knip cache and Rust builds. Other branches restore `main`'s entries and never evict them.

## Release caches

`snow-release.yml` keeps three compiler caches. Only `main` writes them to GitHub Actions' 10 GB cache—tag runs (`snw-v*`) read `main`'s warm caches without writing tag-scoped copies that future tags cannot read and that would evict `main`.

| Cache                                          | Size    | Keyed by                     |
| ---------------------------------------------- | ------- | ---------------------------- |
| Xcode compilation cache (iOS, Swift and clang) | ~1.2 GB | `Podfile.lock`               |
| Gradle build cache (Android)                   | ~150 MB | `pnpm-lock.yaml` and the SHA |
| ccache for the NDK (Android)                   | ~130 MB | `pnpm-lock.yaml`             |

A release reads warm caches after a build-only run on `main` saved them: `gh workflow run snow-release.yml -R Snowyyyyyy1/snow-code --ref main`. Without one, the mobile jobs build cold.

All caches share the repository's 10 GB, and GitHub evicts the least recently used. `setup-gradle`'s own cache stays off (it saved 2.4 GB of downloaded dependencies and evicted `main`'s other caches), and non-`main` release runs pass `save-pnpm-store: false` so filtered installs do not duplicate pnpm stores.

Optional external cache backends keep large build caches off GitHub's 10 GB quota:

- **Rust (`sccache` on S3/R2):** set repository variables `SNOW_SCCACHE_BUCKET` (plus optional `SNOW_SCCACHE_ENDPOINT`, `SNOW_SCCACHE_REGION`) and secrets `SNOW_SCCACHE_ACCESS_KEY_ID` / `SNOW_SCCACHE_SECRET_ACCESS_KEY`. When `SNOW_SCCACHE_BUCKET` is set, Rust jobs use `sccache` and skip `Swatinem/rust-cache`.
- **Android Gradle remote build cache:** set repository variable `SNOW_GRADLE_CACHE_URL` (plus optional secrets `SNOW_GRADLE_CACHE_USER` / `SNOW_GRADLE_CACHE_PASSWORD`). When set, Gradle uses the remote HTTP build cache and skips GitHub's Gradle cache save.

## On-demand release builds

Pushing a `snw-vX.Y.Z` tag keeps the default behavior and builds every package group (`desktop-cli` + `android` + `ios`).

When only desktop, server, web, or CLI code changed, trigger `snow-release.yml` via `workflow_dispatch` with `targets=desktop-cli` (or `skip_mobile=true`) to produce the macOS DMG, npm launcher, CLI archives, and VPS relay QUIC sidecars in ~5 minutes without waiting ~40 minutes for mobile:

```sh
# Fast ~5 min desktop + CLI draft release (skips Android & iOS)
gh workflow run snow-release.yml -R Snowyyyyyy1/snow-code \
  --ref main -f tag=snw-v0.3.0 -f targets=desktop-cli

# Later, append or refresh only iOS or Android into the same draft release
gh workflow run snow-release.yml -R Snowyyyyyy1/snow-code \
  --ref main -f tag=snw-v0.3.0 -f targets=ios
```

`draft_release` merges new asset hashes into the draft's existing `SHA256SUMS` (replacing matching filenames and preserving untouched entries) and regenerates release notes from the combined asset list. Published releases are never modified.

## Local / Mac mini native builds (~4 min)

When native mobile code changes, build the signed Android APK and/or unsigned iOS IPA directly on a local Apple silicon Mac or over SSH on Mac mini (keeping all repo checkouts and caches on `/Volumes/970pro-1T/snw-bench`, never on the internal SSD), then upload straight to the draft GitHub Release. Mac mini is **not** registered as a public-repo GitHub Runner.

```sh
# 1. Dry-run: print full plan and verify toolchain + disk without building or uploading
pnpm run release:native -- --platform both --host local --tag snw-v0.3.0 --dry-run
pnpm run release:native -- --platform both --host macmini --tag snw-v0.3.0 --dry-run

# 2. Warm native build on Mac mini (/Volumes/970pro-1T/snw-bench) + SHA256 verify + upload
export SNW_ANDROID_KEYSTORE_BASE64="$(base64 < /path/to/release.jks | tr -d '\n')"
export SNW_ANDROID_KEYSTORE_PASSWORD="..."
export SNW_ANDROID_KEY_ALIAS="..."
export SNW_ANDROID_KEY_PASSWORD="..."
pnpm run release:native -- --platform both --host macmini --tag snw-v0.3.0 --upload

# 3. Build iOS only on this Mac and merge into an existing draft release
pnpm run release:native -- --platform ios --host local --tag snw-v0.3.0 --upload
```

Security guarantees for Android release signing:

- Passwords are read only from `SNW_ANDROID_*` environment variables (or streamed over SSH stdin for `macmini`) and injected inside the Gradle JVM via an ephemeral `--init-script`.
- Persistent `gradle.properties` is never modified and no plaintext password is ever written to disk or passed in process `argv`.
- Any decoded ephemeral keystore lives in a `0700` temp directory (`0600` file) cleaned up automatically by `Effect.scoped` locally and `trap ... EXIT INT TERM` on `macmini`.
- `--upload` verifies every artifact's SHA-256, merges into the draft release's `SHA256SUMS`, uploads with `gh release upload --clobber`, and refuses to touch a published release unless `--allow-published` is passed explicitly.

## Upstream sync

1. In a side worktree, with `rerere` on: `git merge upstream/main`. Resolve conflicts.
2. `node scripts/snow-fast-check.ts --merge`.
3. `git push origin HEAD:sync/upstream-$(date +%Y%m%d-%H%M)`.
4. Wait for Snow CI to pass on that SHA.
5. Check `git merge-base --is-ancestor origin/main <sha>`, then fast-forward: `git push origin <sha>:main`. Never force-push `main`.

In zsh, quote a refspec built from a variable: `git push origin "${sha}:refs/heads/main"`. Unquoted, zsh reads `:r` in `$sha:refs/...` as a history modifier and git receives a broken refspec.

If `main` moved during the run, merge again on the sync branch and repeat from step 2.

## Landing commits on main

`main` keeps branch protection against deletion and force-pushes (`non_fast_forward`), while full `Snow CI` runs asynchronously on every push to `main` as the deep safety net (Tier B) so normal work lands in seconds instead of waiting minutes on cloud runners:

1. Commit on a branch based on the current `origin/main`.
2. Run `pnpm run land` (verifies clean tree + fast-forward ancestry, runs `snow-fast-check --gate` in ~2–5 s, and fast-forwards `HEAD` to `origin/main`).
3. Full `Snow CI` runs asynchronously on `main` (12 balanced server shards); fix immediately if anything turns red.

For large upstream syncs (`sync/upstream-*`) or risky cross-cutting changes, you can still push to a branch first and wait for `Snow CI` before fast-forwarding `main`.

Do not start a manual run on a branch while its push-triggered run is still going. Both share the concurrency group `snow-ci-<ref>`, which cancels the running one on every branch but `main`, and the cancelled run leaves a failed `Snow Check` on that SHA. Before landing, rerun the cancelled run, or land from the push-triggered run alone.

## Reading results

`gh` may default to upstream's repository in this checkout, so pass `-R Snowyyyyyy1/snow-code`.

```sh
gh run list -R Snowyyyyyy1/snow-code --workflow "Snow CI" --commit <sha>
gh run view -R Snowyyyyyy1/snow-code <run-id>              # job list and conclusions
gh run view -R Snowyyyyyy1/snow-code <run-id> --log-failed # logs of the failed steps
```

Server test shards print task-cache hits. `--verify-hits 1` reruns one replayed file per shard to prove the cache is sound.
