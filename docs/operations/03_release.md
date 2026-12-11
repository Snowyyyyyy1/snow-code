# Release Runbook

Snow Code release workflow: [`.github/workflows/snow-release.yml`](../../.github/workflows/snow-release.yml) (see [snow-ci.md](./snow-ci.md) for on-demand `targets=` dispatch, release caches, and local/Mac mini native builds via `pnpm run release:native`). Upstream's `release.yml`, `deploy-relay.yml`, `desktop-macos-preview*.yml`, and `mobile-android-apk.yml` were removed in this fork.

## Channels and triggers

- **Tag release (`snw-vX.Y.Z`):** Pushing a `snw-v*` tag triggers `snow-release.yml` to build desktop, CLI archives, npm launcher, VPS relay QUIC sidecars, Android APK, and iOS IPA into a draft GitHub Release with merged `SHA256SUMS`.
- **On-demand dispatch (`workflow_dispatch` on `snow-release.yml`):** Accepts `tag` plus `targets` (`all`, `desktop-cli`, `android`, `ios`) or `skip_mobile=true` to build and append a subset of assets into a draft release. Published releases are never modified.
- **Mobile OTA updates:** `pnpm run mobile:ota:publish` publishes JS-only updates compatible with the current native `runtimeVersion`. Native changes require rebuilding via `snow-release.yml` or `pnpm run release:native`.

## Critical release invariants

- **Server self-update ordering:** Connected servers update to the exact client version by downloading the GitHub Release CLI archive (or `npx t3@<version>`). Keep the release graph order strictly: `release` (CLI archives + `SHA256SUMS` + desktop installers) → `publish_cli` (`t3` npm launcher) → `deploy_web` (hosted channel alias). Never publish clients before the archives and npm launcher exist.
- **Standalone CLI archives & Node pin:** `engines.node` in root `package.json` must stay exact (Node SEA builds reject mismatches). There is no macOS x64 CLI archive (SEA is unsupported there; x64 desktop uses Electron).
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is intentionally an old SQLite snapshot to verify forward migrations on packaged builds—never regenerate it on schema changes.
- **Hosted web & marketing:** Vercel Git auto-deployments stay disabled (`apps/{web,marketing}/vercel.ts`). Releases build with `--skip-domain` and alias `app.t3.codes` / `latest.app.t3.codes` (stable) or `nightly.app.t3.codes` + marketing (nightly) only after publication.

## Update feed

Nightly installs check `releases.atom` (the 10 newest git tags), then the `update-feed` release's `nightly.json` pointer, then the GitHub API as fallback. **Never delete the `update-feed` release.**

- If `Check the update feed` fails because stray/preview tags pushed the newest nightly out of `releases.atom`, delete the unneeded tags (`git push origin :refs/tags/<tag>`—converting a release to draft keeps its tag).
- **To pull a bad nightly:** delete its release and tag, run `gh release delete-asset update-feed nightly.json` (so installs fall back until the next tick rewrites it), and move npm's `nightly` dist-tag back with `npm dist-tag add t3@<last-good> nightly`.

## T3 Connect relay deployment

Upstream's `deploy-relay.yml` and `relay-preview.yml` workflows are not active in this fork (Snow Code defaults to the self-hosted L7 blind relay in [`infra/vps-relay`](../../infra/vps-relay/README.md)). If you deploy the Cloudflare/Alchemy `infra/relay` stack yourself, see [infra/relay/README.md](../../infra/relay/README.md#deployment-ci) for required variables/secrets and keep `.env.example` in sync with public identifiers.

### Managed tunnel cleanup rollout

`RELAY_TUNNEL_CLEANUP_MODE` and `RELAY_LEGACY_TUNNEL_CLEANUP_MODE` accept `off` (default), `dry-run`, or `enabled` and take effect on the next relay deploy (without `force`). Monitor `relay.managed_endpoint_reaper.sweep` spans in Axiom. To stop cleanup during an incident, set the mode to `off` and redeploy the relay.

## Mobile releases

- **iOS IPA and Android APK:** Built by `.github/workflows/snow-release.yml` (on `snw-v*` tags or `workflow_dispatch` with `targets=ios|android|all`) or locally / on Mac mini with `pnpm run release:native` (see [snow-ci.md](./snow-ci.md#local--mac-mini-native-builds-4-min)).
- **iOS signing:** CI also writes `snow-code-<version>-ios-signed.ipa` when the secrets `SNW_IOS_SIGNING_P12_BASE64`, `SNW_IOS_SIGNING_P12_PASSWORD` and `SNW_IOS_PROFILES_BASE64` (a tgz of the three `moe.snw.snowcode*` profiles) exist; without them it ships the unsigned IPA only. The signature is Apple Development, so the IPA installs only on devices registered in the profiles. Renew the secrets before the profiles expire (the earliest is December 2027). `scripts/snow-ios-resign.sh <unsigned.ipa> <signed.ipa> <identity> <profiles-dir>` does the same signing locally.
- **Mobile JS OTA:** Published with `pnpm run mobile:ota:publish` when native modules and `runtimeVersion` have not changed.

## Windows payload topology and update validation

Windows packages the bundled server and its unpacked native modules in `resources/server.asar` (+ `server.asar.unpacked`) and embeds the matching-architecture Linux CLI archive as `resources/wsl-runtime.tar.gz` + SHA-256 sidecar (passed via `--wsl-runtime`). Avoid whole-package smart unpacking (keeps unpacked file counts and NSIS differential blockmaps bounded). `scripts/build-desktop-artifact.ts` enforces all structural, native-load, and WSL archive checks at build time.

## One-time credentials setup

### npm OIDC trusted publishing

Configure npm Trusted Publishing for `.github/workflows/snow-release.yml` if publishing the CLI launcher tarball with `npm publish --provenance`.

### Apple signing and notarization (macOS)

- **Secrets:** `CSC_LINK` (base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (raw `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `MACOS_PROVISIONING_PROFILE` (base64 profile for `com.t3tools.t3code` with Associated Domains).
- **Variables:** `APPLE_TEAM_ID`, optional `CLERK_PASSKEY_RP_DOMAINS`.
- The packager only enables passkey entitlements (`keychain-access-groups`, `com.apple.developer.web-browser.public-key-credential`) present in the provisioning profile; regenerate and re-upload `MACOS_PROVISIONING_PROFILE` after Apple approves managed capabilities. Complete Clerk AASA setup per [Connect setup](./02_connect-setup.md#desktop-passkeys).

### Azure Trusted Signing (Windows)

Set secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` with an Entra service principal granted Trusted Signing permissions.

## Ongoing stable release checklist

1. Verify `Snow CI` is green on `main`.
2. Tag `snw-vX.Y.Z` (or dispatch `.github/workflows/snow-release.yml` on `main` with `tag=snw-vX.Y.Z` and the desired `targets`).
3. Verify the draft GitHub Release contains the expected desktop, CLI, QUIC sidecar, and mobile assets with a matching `SHA256SUMS`.
4. Smoke-test the draft artifacts, then publish the release.
