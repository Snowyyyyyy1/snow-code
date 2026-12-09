# Snow Code Mobile Self-Hosted OTA Updates

Snow Code mobile (`apps/mobile`) supports self-hosted over-the-air (OTA) JS/asset updates using **Expo Updates Protocol v1** without Expo EAS. Pure JS/TS changes publish in ~20–40 seconds instead of rebuilding a native IPA/APK.

> `apps/mobile-nitro` uses Nitro UI (not Expo) and is not covered by Expo Updates.

## Zero-breaking defaults

When `T3CODE_MOBILE_OTA_URL` (and `T3CODE_EAS_PROJECT_ID`) are unset, `apps/mobile/app.config.ts` sets `updates.enabled = false` and omits `updates.url`. Local development and unsigned native builds behave identically to before.

## 1. One-time key & certificate setup (code signing)

`expo-updates` verifies manifests with `rsa-v1_5-sha256` against an embedded X.509 certificate that carries `keyUsage = digitalSignature` and `extendedKeyUsage = codeSigning`.

Generate a 2048-bit RSA keypair and self-signed code-signing certificate offline (keep the private key in 1Password or a build secret; **never commit `ota-private.pem`**):

```sh
openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
  -keyout ota-private.pem \
  -out ota-cert.pem \
  -subj "/CN=Snow Code OTA" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=codeSigning"
```

## 2. Enable OTA in a native build

Set these environment variables when running `expo prebuild` / native Release builds:

```sh
export APP_VARIANT=production
export T3CODE_MOBILE_OTA_URL="https://ota.snw.moe/prod/manifest"
export T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE="/path/to/ota-cert.pem"
export T3CODE_MOBILE_OTA_CODE_SIGNING_KEY_ID="main"
```

- `T3CODE_MOBILE_OTA_URL`: manifest endpoint URL (adds `expo-channel-name: prod|preview` automatically via `requestHeaders`).
- `T3CODE_MOBILE_OTA_CHANNEL`: optional override for `expo-channel-name`.
- `T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE`: path to the public X.509 PEM certificate embedded into the native binary.
- `T3CODE_MOBILE_UPDATES_ENABLED=0`: force-disables OTA even when a URL is set.

## 3. Static directory layout

`scripts/snow-ota-publish.ts` generates a pure static Expo Updates Protocol v1 tree:

```text
<out-dir>/
  <channel>/
    latest.json
    <runtimeVersion>/
      <platform>/                # ios | android
        manifest.json            # Signed Expo Updates v1 manifest bytes
        manifest.sig             # Optional: expo-signature header value
        headers.json             # Required HTTP response headers
        bundles/<md5>.hbc        # Launch JS/Hermes bundle
        assets/<md5>.<ext>       # Content-addressed static assets
```

## 4. Hosting options

### Option A: megabox nginx (static files + header routing)

Sync `<out-dir>` to `/var/www/snow-ota` and route `GET /<channel>/manifest` using the `Expo-Runtime-Version` and `Expo-Platform` headers sent by `expo-updates`:

```nginx
server {
    listen 443 ssl http2;
    server_name ota.snw.moe;
    root /var/www/snow-ota;

    # Immutable bundles and assets
    location ~ ^/(prod|preview)/[a-f0-9]+/(ios|android)/(bundles|assets)/ {
        add_header Cache-Control "public, max-age=31536000, immutable" always;
        try_files $uri =404;
    }

    # Expo Updates Protocol v1 manifest endpoint
    location ~ ^/(prod|preview)/manifest$ {
        set $channel $1;
        set $rv $http_expo_runtime_version;
        set $plat $http_expo_platform;

        # Guard against path traversal and unsupported values
        if ($rv !~ "^[A-Za-z0-9._-]+$") { return 400; }
        if ($plat !~ "^(ios|android)$") { return 400; }

        add_header expo-protocol-version "1" always;
        add_header expo-sfv-version "0" always;
        add_header Cache-Control "private, max-age=0" always;
        default_type "application/expo+json; charset=utf-8";

        # If code signing is enabled, serve the expo-signature value from manifest.sig
        # via nginx njs / lua or a small reverse proxy; for unsigned dev/private hosts,
        # static try_files alone is sufficient.
        try_files /$channel/$rv/$plat/manifest.json @no_update;
    }

    # Missing runtimeVersion => 204 No Content (safe skip for old native binaries)
    location @no_update {
        add_header expo-protocol-version "1" always;
        return 204;
    }
}
```

### Option B: Cloudflare R2 + thin Worker

Upload `<out-dir>` to an R2 bucket (`rclone sync` / `wrangler r2`) and attach a ~30-line Worker on `/<channel>/manifest` that:

1. Reads `Expo-Runtime-Version` and `Expo-Platform` headers.
2. Fetches `<channel>/<rv>/<platform>/manifest.json` and `headers.json` from R2.
3. Returns `204` with `expo-protocol-version: 1` when the key does not exist (runtimeVersion mismatch).
4. Otherwise returns the raw `manifest.json` bytes with every header from `headers.json` (including `expo-signature`).

## 5. Publishing an OTA update (~30s)

Dry-run locally (exports and validates manifest/fingerprint without uploading):

```sh
node scripts/snow-ota-publish.ts \
  --channel prod \
  --platform ios \
  --base-url https://ota.snw.moe \
  --dry-run
```

Build and sign a production OTA for both platforms, then upload to your static host:

```sh
node scripts/snow-ota-publish.ts \
  --channel prod \
  --platform all \
  --base-url https://ota.snw.moe \
  --out-dir /tmp/snow-ota-dist \
  --private-key-path /path/to/ota-private.pem

rsync -az --delete /tmp/snow-ota-dist/ megabox:/var/www/snow-ota/
```

The script also reads `SNOW_OTA_BASE_URL`, `SNOW_OTA_PRIVATE_KEY_PATH`, or `SNOW_OTA_PRIVATE_KEY_PEM` from the environment (so you can inject the key from 1Password via `op run`).

## 6. RuntimeVersion / Fingerprint gate (when a native rebuild is required)

`apps/mobile/app.config.ts` sets `runtimeVersion.policy = "fingerprint"` for `preview` and `production`, and `apps/mobile/fingerprint.config.js` hashes:

- Expo config, plugins, native modules under `apps/mobile/modules/`, and `package.json` native dependencies
- `appMajorVersion` from `app.config.ts`
- `native/apple-speech/AppleSpeechEngine.swift`
- `native/iroh-direct/` (`Cargo.toml`, `Cargo.lock`, `src/`)

Because every manifest is published under `/<channel>/<runtimeVersion>/<platform>/`, an older native binary requesting its old `Expo-Runtime-Version` receives `204 No Content` and safely skips incompatible JS bundles instead of crashing.

**Rebuild and distribute a new native IPA/APK whenever any of these change:**

- Adding, removing, or upgrading native packages / CocoaPods / Gradle dependencies
- Modifying Swift/ObjC/Kotlin code in `apps/mobile/modules/*` or Expo config plugins in `apps/mobile/plugins/*`
- Modifying Rust native crates (`native/iroh-direct`) or `native/apple-speech`
- Changing app permissions, URL schemes, entitlements, widgets, or the major app version

## 7. Cross-fingerprint native app update checks (`latest.json`)

Because `expo-updates` skips updates when the native binary's `runtimeVersion` (fingerprint) changes, and `apps/mobile-nitro` does not use Expo Updates, both mobile clients can check a static `latest.json` manifest at launch, on foreground return (after 15 minutes in background), and in **Settings → About**.

### URL resolution

1. If `T3CODE_MOBILE_NATIVE_UPDATE_URL` is set, clients fetch that URL directly.
2. Otherwise, if `T3CODE_MOBILE_OTA_URL` is set (for example `https://ota.snw.moe/prod/manifest`), clients derive `https://ota.snw.moe/prod/latest.json`.
3. When neither is configured, or when the device is offline / the request fails, the check is skipped silently without interrupting app usage.

### Example `latest.json`

```json
{
  "version": "0.4.0",
  "runtimeVersion": "8e1c4a9b2f7d...",
  "minVersion": "0.3.0",
  "ios": {
    "url": "https://github.com/Snowyyyyyy1/snow-code/releases/latest",
    "notes": "Includes native E2EE crypto and push navigation fixes."
  },
  "android": {
    "url": "https://github.com/Snowyyyyyy1/snow-code/releases/latest",
    "notes": "Includes native E2EE crypto and push navigation fixes."
  }
}
```

### Trigger rules

Clients compare `latest.json` against the installed binary's true native version (`Application.nativeApplicationVersion` in `apps/mobile`, `t3Platform().getAppBuild().version` in `apps/mobile-nitro`, never overwritten by JS OTA bundles) and `Updates.runtimeVersion`:

- `currentVersion < minVersion`: shows a non-dismissible **Update required** banner linking to `ios.url` / `android.url`.
- `currentVersion <= version` and `currentRuntimeVersion !== runtimeVersion`: shows an update banner explaining that the native binary fingerprint changed and can no longer receive OTA updates.
- `currentVersion < version`: shows an update banner for the newer native package.
- Per-platform `ios.runtimeVersion` / `android.runtimeVersion` (or `platforms.<platform>.runtimeVersion` emitted by `scripts/snow-ota-publish.ts`) override the top-level `runtimeVersion` when present.
