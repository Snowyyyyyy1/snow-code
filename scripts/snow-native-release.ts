#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  mergeSha256Sums,
  parseSha256Sums,
  resolveReleaseTargets,
} from "../.github/scripts/snow-release-targets.cjs";

export { mergeSha256Sums, parseSha256Sums, resolveReleaseTargets };

export const DEFAULT_REPO = "Snowyyyyyy1/snow-code";
export const DEFAULT_MACMINI_SSH = "macmini";
export const DEFAULT_MACMINI_DIR = "/Volumes/970pro-1T/snw-bench";
export const DEFAULT_MOBILE_OTA_URL = "https://ota.snw.moe/prod/manifest";
export const DEFAULT_MOBILE_OTA_CHANNEL = "prod";
export const DEFAULT_MOBILE_OTA_KEY_ID = "main";

export const NativePlatform = Schema.Literals(["ios", "android", "both"]);
export type NativePlatform = typeof NativePlatform.Type;

export const BuildHost = Schema.Literals(["local", "macmini"]);
export type BuildHost = typeof BuildHost.Type;

export const ReleaseTagSchema = Schema.String.check(
  Schema.isPattern(/^snw-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
);

const DesktopPackageJsonSchema = Schema.Struct({
  version: Schema.NonEmptyString,
});
const decodeDesktopPackageJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopPackageJsonSchema),
);

const GhReleaseViewSchema = Schema.Struct({
  isDraft: Schema.Boolean,
  url: Schema.optional(Schema.String),
  assets: Schema.Array(Schema.Struct({ name: Schema.String })),
});
const decodeGhReleaseView = Schema.decodeUnknownEffect(Schema.fromJsonString(GhReleaseViewSchema));

export class NativeReleaseError extends Schema.TaggedError<NativeReleaseError>()(
  "NativeReleaseError",
  {
    code: Schema.Literals([
      "InvalidOptions",
      "MissingSigningSecrets",
      "OtaVerificationFailed",
      "CommandFailed",
      "ReleasePublished",
      "ChecksumMismatch",
      "IoError",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `[${this.code}] ${this.detail}`;
  }
}

const isNativeReleaseError = Schema.is(NativeReleaseError);

export interface SelectedPlatforms {
  readonly ios: boolean;
  readonly android: boolean;
}

export interface HostPaths {
  readonly host: BuildHost;
  readonly workDir: string;
  readonly outDir: string;
  readonly cacheRoot: string;
  readonly gradleUserHome: string;
  readonly ccacheDir: string;
  readonly xcodeCasDir: string;
  readonly cargoHome: string;
  readonly tmpDir: string;
}

export interface MobileOtaConfig {
  readonly url: string;
  readonly channel: string;
  readonly keyId: string;
  readonly certificatePem: string;
}

export interface NativeReleasePlan {
  readonly platform: NativePlatform;
  readonly selected: SelectedPlatforms;
  readonly host: BuildHost;
  readonly sshTarget: string;
  readonly remoteDir: string;
  readonly repo: string;
  readonly ref: string;
  readonly tag: string | undefined;
  readonly version: string;
  readonly upload: boolean;
  readonly allowPublished: boolean;
  readonly dryRun: boolean;
  readonly paths: HostPaths;
  readonly expectedArtifacts: ReadonlyArray<string>;
  readonly ota: {
    readonly url: string;
    readonly channel: string;
    readonly keyId: string;
  };
}

export interface AndroidSigningMaterial {
  readonly keystoreBase64: string | undefined;
  readonly keystorePath: string | undefined;
  readonly keystorePassword: string;
  readonly keyAlias: string;
  readonly keyPassword: string;
}

export function resolveSelectedPlatforms(platform: NativePlatform): SelectedPlatforms {
  return {
    ios: platform === "ios" || platform === "both",
    android: platform === "android" || platform === "both",
  };
}

export function extractVersionFromTag(tag: string): string {
  if (!/^snw-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
    throw new NativeReleaseError({
      code: "InvalidOptions",
      detail: `Release tag must match snw-vX.Y.Z; got '${tag}'.`,
    });
  }
  return tag.slice("snw-v".length);
}

export function resolveHostPaths(input: {
  readonly host: BuildHost;
  readonly workspaceRoot: string;
  readonly remoteDir: string;
  readonly version: string;
}): HostPaths {
  if (input.host === "macmini") {
    const base = input.remoteDir.replace(/\/+$/, "");
    return {
      host: "macmini",
      workDir: `${base}/repo`,
      outDir: `${base}/out/${input.version}`,
      cacheRoot: `${base}/caches`,
      gradleUserHome: `${base}/caches/gradle`,
      ccacheDir: `${base}/caches/ccache`,
      xcodeCasDir: `${base}/caches/xcode-cas`,
      cargoHome: `${base}/caches/cargo`,
      tmpDir: `${base}/caches/tmp`,
    };
  }
  const base = input.workspaceRoot.replace(/\/+$/, "");
  return {
    host: "local",
    workDir: base,
    outDir: `${base}/out/native-release/${input.version}`,
    cacheRoot: `${base}/.cache/snow-native-release`,
    gradleUserHome: `${base}/.cache/snow-native-release/gradle`,
    ccacheDir: `${base}/.cache/snow-native-release/ccache`,
    xcodeCasDir: `${base}/.cache/snow-native-release/xcode-cas`,
    cargoHome: `${base}/.cache/snow-native-release/cargo`,
    tmpDir: `${base}/.cache/snow-native-release/tmp`,
  };
}

export function expectedArtifactNames(version: string, selected: SelectedPlatforms): Array<string> {
  const names: Array<string> = [];
  if (selected.ios) names.push(`snow-code-${version}-ios-unsigned.ipa`);
  if (selected.android) names.push(`snow-code-${version}-android-arm64.apk`);
  return names;
}

export function buildReleasePlan(input: {
  readonly platform: NativePlatform;
  readonly host: BuildHost;
  readonly sshTarget: string;
  readonly remoteDir: string;
  readonly repo: string;
  readonly ref: string;
  readonly tag: string | undefined;
  readonly fallbackVersion: string;
  readonly upload: boolean;
  readonly allowPublished: boolean;
  readonly dryRun: boolean;
  readonly workspaceRoot: string;
  readonly otaUrl?: string;
  readonly otaChannel?: string;
  readonly otaKeyId?: string;
}): Effect.Effect<NativeReleasePlan, NativeReleaseError> {
  return Effect.try({
    try: () => {
      if (input.upload && !input.tag) {
        throw new NativeReleaseError({
          code: "InvalidOptions",
          detail: "--upload requires --tag snw-vX.Y.Z.",
        });
      }
      if (input.host === "macmini" && !input.remoteDir.startsWith("/Volumes/")) {
        throw new NativeReleaseError({
          code: "InvalidOptions",
          detail: `Mac mini remote directory must live on an external volume under /Volumes/ (got '${input.remoteDir}') so the internal SSD is never filled.`,
        });
      }
      const version = input.tag ? extractVersionFromTag(input.tag) : input.fallbackVersion;
      const selected = resolveSelectedPlatforms(input.platform);
      const paths = resolveHostPaths({
        host: input.host,
        workspaceRoot: input.workspaceRoot,
        remoteDir: input.remoteDir,
        version,
      });
      return {
        platform: input.platform,
        selected,
        host: input.host,
        sshTarget: input.sshTarget,
        remoteDir: input.remoteDir,
        repo: input.repo,
        ref: input.ref,
        tag: input.tag,
        version,
        upload: input.upload,
        allowPublished: input.allowPublished,
        dryRun: input.dryRun,
        paths,
        expectedArtifacts: expectedArtifactNames(version, selected),
        ota: {
          url: input.otaUrl?.trim() || DEFAULT_MOBILE_OTA_URL,
          channel: input.otaChannel?.trim() || DEFAULT_MOBILE_OTA_CHANNEL,
          keyId: input.otaKeyId?.trim() || DEFAULT_MOBILE_OTA_KEY_ID,
        },
      };
    },
    catch: (error) =>
      isNativeReleaseError(error)
        ? error
        : new NativeReleaseError({
            code: "InvalidOptions",
            detail: String(error),
            cause: error,
          }),
  });
}

// Injects AGP signing properties from environment variables inside the Gradle JVM so
// plaintext passwords are never written to gradle.properties or exposed in process argv.
export function buildGradleSigningInitScript(): string {
  return [
    "def props = new HashMap(gradle.startParameter.projectProperties)",
    'def storeFile = System.getenv("SNW_ANDROID_KEYSTORE_FILE")',
    'def storePass = System.getenv("SNW_ANDROID_KEYSTORE_PASSWORD")',
    'def keyAlias = System.getenv("SNW_ANDROID_KEY_ALIAS")',
    'def keyPass = System.getenv("SNW_ANDROID_KEY_PASSWORD")',
    "if (!storeFile || !storePass || !keyAlias || !keyPass) {",
    '  throw new GradleException("SNW_ANDROID_* signing environment variables are missing.")',
    "}",
    'props.put("android.injected.signing.store.file", storeFile)',
    'props.put("android.injected.signing.store.password", storePass)',
    'props.put("android.injected.signing.key.alias", keyAlias)',
    'props.put("android.injected.signing.key.password", keyPass)',
    "gradle.startParameter.projectProperties = props",
    "",
  ].join("\n");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildToolchainProbeScript(input: {
  readonly diskPath: string;
  readonly selected: SelectedPlatforms;
  readonly checkMount: boolean;
}): string {
  const lines = [
    "set -u",
    `DISK_PATH=${shellQuote(input.diskPath)}`,
    'echo "=== Host ==="',
    "uname -srm",
    "sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || true",
    'echo "=== Disk ==="',
  ];
  if (input.checkMount) {
    lines.push(
      'VOLUME_ROOT="$(printf "%s" "$DISK_PATH" | awk -F/ \'{print "/"$2"/"$3}\')"',
      'if [ ! -d "$VOLUME_ROOT" ]; then echo "MISSING: external volume $VOLUME_ROOT is not mounted"; exit 1; fi',
      'df -h "$VOLUME_ROOT"',
    );
  } else {
    lines.push('df -h "$DISK_PATH"');
  }
  lines.push(
    'echo "=== Toolchain ==="',
    'check_cmd() { if command -v "$1" >/dev/null 2>&1; then printf "OK      %-14s %s\\n" "$1" "$(command -v "$1")"; else printf "MISSING %-14s\\n" "$1"; fi; }',
    "check_cmd node",
    "check_cmd pnpm",
    "check_cmd cargo",
    "check_cmd rustup",
    "check_cmd gh",
  );
  if (input.selected.ios) {
    lines.push("check_cmd xcodebuild", "check_cmd pod", "check_cmd xcbeautify");
    lines.push(
      'if command -v rustup >/dev/null 2>&1 && rustup target list --installed | grep -qx aarch64-apple-ios; then echo "OK      rust-target    aarch64-apple-ios"; else echo "MISSING rust-target    aarch64-apple-ios"; fi',
    );
  }
  if (input.selected.android) {
    lines.push("check_cmd java", "check_cmd ccache");
    lines.push(
      'if [ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME" ]; then echo "OK      ANDROID_HOME   $ANDROID_HOME"; else echo "MISSING ANDROID_HOME"; fi',
      'if [ -n "${ANDROID_NDK_HOME:-}" ] && [ -d "$ANDROID_NDK_HOME" ]; then echo "OK      ANDROID_NDK    $ANDROID_NDK_HOME"; else echo "MISSING ANDROID_NDK_HOME"; fi',
      'if command -v rustup >/dev/null 2>&1 && rustup target list --installed | grep -qx aarch64-linux-android; then echo "OK      rust-target    aarch64-linux-android"; else echo "MISSING rust-target    aarch64-linux-android"; fi',
    );
  }
  return `${lines.join("\n")}\n`;
}

export function assertPublicOtaCertificatePem(
  rawPem: string,
): Effect.Effect<string, NativeReleaseError> {
  return Effect.suspend(() => {
    const trimmed = rawPem.trim();
    if (!trimmed) {
      return Effect.fail(
        new NativeReleaseError({
          code: "MissingSigningSecrets",
          detail:
            "Mobile OTA release builds require a public X.509 PEM certificate via T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE or T3CODE_MOBILE_OTA_CODE_SIGNING_CERT_PEM.",
        }),
      );
    }
    if (trimmed.includes("PRIVATE KEY")) {
      return Effect.fail(
        new NativeReleaseError({
          code: "OtaVerificationFailed",
          detail:
            "Refusing to embed a private key as the mobile OTA certificate; provide the public X.509 PEM certificate only.",
        }),
      );
    }
    if (!trimmed.includes("BEGIN CERTIFICATE")) {
      return Effect.fail(
        new NativeReleaseError({
          code: "OtaVerificationFailed",
          detail: "Mobile OTA signing certificate must be a PEM-encoded X.509 certificate.",
        }),
      );
    }
    return Effect.succeed(`${trimmed}\n`);
  });
}

const IosExpoPlistSchema = Schema.Struct({
  EXUpdatesEnabled: Schema.optional(Schema.Unknown),
  EXUpdatesURL: Schema.optional(Schema.Unknown),
  EXUpdatesCodeSigningCertificate: Schema.optional(Schema.Unknown),
});
const decodeIosExpoPlist = Schema.decodeUnknownEffect(Schema.fromJsonString(IosExpoPlistSchema));

export const verifyIosExpoPlistJson = Effect.fn("SnowNativeRelease.verifyIosExpoPlistJson")(
  function* (rawJson: string, expectedUrl: string) {
    const parsed = yield* decodeIosExpoPlist(rawJson).pipe(
      Effect.mapError(
        (cause) =>
          new NativeReleaseError({
            code: "OtaVerificationFailed",
            detail: "Failed to parse Expo.plist JSON from built IPA.",
            cause,
          }),
      ),
    );
    const enabled = parsed.EXUpdatesEnabled;
    if (enabled !== true && enabled !== 1) {
      return yield* new NativeReleaseError({
        code: "OtaVerificationFailed",
        detail: `iOS Expo.plist EXUpdatesEnabled must be 1/true (got ${String(enabled)}).`,
      });
    }
    const url = parsed.EXUpdatesURL;
    if (typeof url !== "string" || url.trim() === "" || url !== expectedUrl) {
      return yield* new NativeReleaseError({
        code: "OtaVerificationFailed",
        detail: `iOS Expo.plist EXUpdatesURL mismatch: got '${String(url)}', expected '${expectedUrl}'.`,
      });
    }
    const cert = parsed.EXUpdatesCodeSigningCertificate;
    if (typeof cert !== "string" || !cert.includes("BEGIN CERTIFICATE")) {
      return yield* new NativeReleaseError({
        code: "OtaVerificationFailed",
        detail: "iOS Expo.plist EXUpdatesCodeSigningCertificate is missing or empty.",
      });
    }
  },
);

export function verifyAndroidManifestXml(
  xml: string,
  expectedUrl: string,
): Effect.Effect<void, NativeReleaseError> {
  return Effect.suspend(() => {
    const readMeta = (name: string): string | null => {
      const pattern = new RegExp(
        `<meta-data[^>]*android:name="${name.replaceAll(".", "\\.")}"[^>]*>`,
        "g",
      );
      const tag = pattern.exec(xml)?.[0];
      if (!tag) return null;
      return /android:value="([^"]*)"/.exec(tag)?.[1] ?? null;
    };
    const enabled = readMeta("expo.modules.updates.ENABLED");
    if (enabled !== "true") {
      return Effect.fail(
        new NativeReleaseError({
          code: "OtaVerificationFailed",
          detail: `AndroidManifest.xml expo.modules.updates.ENABLED must be "true" (got '${String(enabled)}').`,
        }),
      );
    }
    const url = readMeta("expo.modules.updates.EXPO_UPDATE_URL");
    if (!url || url !== expectedUrl) {
      return Effect.fail(
        new NativeReleaseError({
          code: "OtaVerificationFailed",
          detail: `AndroidManifest.xml expo.modules.updates.EXPO_UPDATE_URL mismatch: got '${String(url)}', expected '${expectedUrl}'.`,
        }),
      );
    }
    const cert = readMeta("expo.modules.updates.CODE_SIGNING_CERTIFICATE");
    if (!cert || !cert.includes("BEGIN CERTIFICATE")) {
      return Effect.fail(
        new NativeReleaseError({
          code: "OtaVerificationFailed",
          detail:
            "AndroidManifest.xml expo.modules.updates.CODE_SIGNING_CERTIFICATE is missing or empty.",
        }),
      );
    }
    return Effect.void;
  });
}

export function buildRemoteBuildScript(
  plan: NativeReleasePlan,
  options: { readonly otaCertificatePem?: string } = {},
): string {
  const initScriptB64 = Buffer.from(buildGradleSigningInitScript(), "utf8").toString("base64");
  const otaCertB64 = options.otaCertificatePem
    ? Buffer.from(options.otaCertificatePem, "utf8").toString("base64")
    : undefined;
  const lines = [
    "set -euo pipefail",
    `REMOTE_DIR=${shellQuote(plan.remoteDir)}`,
    `WORK_DIR=${shellQuote(plan.paths.workDir)}`,
    `OUT_DIR=${shellQuote(plan.paths.outDir)}`,
    `VERSION=${shellQuote(plan.version)}`,
    `REF=${shellQuote(plan.ref)}`,
    `REPO_URL=${shellQuote(`https://github.com/${plan.repo}.git`)}`,
    'VOLUME_ROOT="$(printf "%s" "$REMOTE_DIR" | awk -F/ \'{print "/"$2"/"$3}\')"',
    '[ -d "$VOLUME_ROOT" ] || { echo "External volume $VOLUME_ROOT is not mounted" >&2; exit 1; }',
    `mkdir -p ${shellQuote(plan.paths.outDir)} ${shellQuote(plan.paths.gradleUserHome)} ${shellQuote(plan.paths.ccacheDir)} ${shellQuote(plan.paths.xcodeCasDir)} ${shellQuote(plan.paths.cargoHome)} ${shellQuote(plan.paths.tmpDir)}`,
    `export GRADLE_USER_HOME=${shellQuote(plan.paths.gradleUserHome)}`,
    `export CCACHE_DIR=${shellQuote(plan.paths.ccacheDir)}`,
    `export CARGO_HOME=${shellQuote(plan.paths.cargoHome)}`,
    `export TMPDIR=${shellQuote(plan.paths.tmpDir)}`,
    'export APP_VARIANT="production"',
    'export EXPO_NO_GIT_STATUS="1"',
    'export T3CODE_MOBILE_VERSION="$VERSION"',
    `export T3CODE_MOBILE_OTA_URL=${shellQuote(plan.ota.url)}`,
    `export T3CODE_MOBILE_OTA_CHANNEL=${shellQuote(plan.ota.channel)}`,
    `export T3CODE_MOBILE_OTA_CODE_SIGNING_KEY_ID=${shellQuote(plan.ota.keyId)}`,
    'OTA_CERT_FILE="$TMPDIR/snow-ota-public-$$.pem"',
    ...(otaCertB64
      ? [
          `printf "%s" ${shellQuote(otaCertB64)} | base64 -d > "$OTA_CERT_FILE"`,
          'export T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE="$OTA_CERT_FILE"',
        ]
      : [
          'if [ -n "${T3CODE_MOBILE_OTA_CODE_SIGNING_CERT_PEM:-}" ]; then printf "%s\\n" "$T3CODE_MOBILE_OTA_CODE_SIGNING_CERT_PEM" > "$OTA_CERT_FILE"; export T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE="$OTA_CERT_FILE"; fi',
        ]),
    '[ -n "${T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE:-}" ] && [ -s "$T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE" ] || { echo "Missing public OTA certificate in T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE" >&2; exit 1; }',
    'if grep -q "PRIVATE KEY" "$T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE"; then echo "Refusing private key as OTA certificate" >&2; exit 1; fi',
    'grep -q "BEGIN CERTIFICATE" "$T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE" || { echo "Invalid OTA public certificate PEM" >&2; exit 1; }',
    'if [ ! -d "$WORK_DIR/.git" ]; then git clone "$REPO_URL" "$WORK_DIR"; fi',
    'cd "$WORK_DIR"',
    "git fetch origin --tags",
    'git checkout --detach "$REF"',
    'trap \'rm -f "$OTA_CERT_FILE"; cd "$WORK_DIR" && git checkout -- . 2>/dev/null || true\' EXIT INT TERM',
    "pnpm install --filter=@t3tools/mobile... --filter=@t3tools/scripts...",
    'node scripts/update-release-package-versions.ts "$VERSION"',
  ];

  if (plan.selected.ios) {
    lines.push(
      'echo "=== Building iOS IPA ($VERSION) ==="',
      "rustup target add aarch64-apple-ios",
      "apps/mobile/modules/t3-iroh/scripts/build-iroh.sh ios-device",
      "(cd apps/mobile && node_modules/.bin/expo prebuild --clean --platform ios)",
      'IOS_DIR="$WORK_DIR/apps/mobile/ios"',
      'WORKSPACE="$(find "$IOS_DIR" -maxdepth 1 -name \'*.xcworkspace\' -exec basename {} \\; | head -1)"',
      'SCHEME="${WORKSPACE%.xcworkspace}"',
      'ARCHIVE="$TMPDIR/SnowCode-$VERSION.xcarchive"',
      'rm -rf "$ARCHIVE"',
      '(cd "$IOS_DIR" && xcodebuild archive -workspace "$WORKSPACE" -scheme "$SCHEME" -configuration Release -sdk iphoneos -destination "generic/platform=iOS" -archivePath "$ARCHIVE" -showBuildTimingSummary CODE_SIGNING_ALLOWED=NO COMPILER_INDEX_STORE_ENABLE=NO DEBUG_INFORMATION_FORMAT=dwarf COMPILATION_CACHE_ENABLE_CACHING=YES COMPILATION_CACHE_CAS_PATH="$REMOTE_DIR/caches/xcode-cas")',
      'STAGE="$(mktemp -d "$TMPDIR/ipa.XXXXXX")"',
      'mkdir -p "$STAGE/Payload"',
      'cp -R "$ARCHIVE"/Products/Applications/*.app "$STAGE/Payload/"',
      `rm -f "$OUT_DIR/snow-code-$VERSION-ios-unsigned.ipa"`,
      '(cd "$STAGE" && zip -qry "$OUT_DIR/snow-code-$VERSION-ios-unsigned.ipa" Payload)',
      'rm -rf "$STAGE" "$ARCHIVE"',
      'VERIFY_IPA="$(mktemp -d "$TMPDIR/ipa-ota.XXXXXX")"',
      'unzip -q "$OUT_DIR/snow-code-$VERSION-ios-unsigned.ipa" \'Payload/*.app/Expo.plist\' -d "$VERIFY_IPA"',
      'PLIST="$(ls "$VERIFY_IPA"/Payload/*.app/Expo.plist | head -1)"',
      '[ -f "$PLIST" ] || { echo "iOS OTA assertion failed: Expo.plist missing" >&2; rm -rf "$VERIFY_IPA"; exit 1; }',
      'plutil -convert json -o "$VERIFY_IPA/Expo.json" "$PLIST"',
      'node -e \'const fs=require("node:fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const u=process.argv[2];if((d.EXUpdatesEnabled!==true&&d.EXUpdatesEnabled!==1)||d.EXUpdatesURL!==u||typeof d.EXUpdatesCodeSigningCertificate!=="string"||!d.EXUpdatesCodeSigningCertificate.includes("BEGIN CERTIFICATE")){console.error("iOS Expo.plist OTA verification failed",d);process.exit(1);}\' "$VERIFY_IPA/Expo.json" "$T3CODE_MOBILE_OTA_URL"',
      'rm -rf "$VERIFY_IPA"',
    );
  }

  if (plan.selected.android) {
    lines.push(
      'echo "=== Building Android APK ($VERSION) ==="',
      "rustup target add aarch64-linux-android",
      "apps/mobile/modules/t3-iroh/scripts/build-iroh.sh android",
      "(cd apps/mobile && node_modules/.bin/expo prebuild --clean --platform android --no-install)",
      'SIGNING_TMP="$(mktemp -d "$TMPDIR/signing.XXXXXX")"',
      'chmod 700 "$SIGNING_TMP"',
      'cleanup_remote() { rm -rf "$SIGNING_TMP" "$OTA_CERT_FILE"; cd "$WORK_DIR" && git checkout -- . 2>/dev/null || true; }',
      "trap cleanup_remote EXIT INT TERM",
      // Signing secrets arrive over stdin (fd 0) as 4 lines: keystore_b64, store_pass, key_alias, key_pass.
      "IFS= read -r KEYSTORE_B64",
      "IFS= read -r SNW_ANDROID_KEYSTORE_PASSWORD",
      "IFS= read -r SNW_ANDROID_KEY_ALIAS",
      "IFS= read -r SNW_ANDROID_KEY_PASSWORD",
      'printf "%s" "$KEYSTORE_B64" | base64 -d > "$SIGNING_TMP/release.jks"',
      'chmod 600 "$SIGNING_TMP/release.jks"',
      `printf "%s" ${shellQuote(initScriptB64)} | base64 -d > "$SIGNING_TMP/signing.init.gradle"`,
      'export SNW_ANDROID_KEYSTORE_FILE="$SIGNING_TMP/release.jks"',
      "export SNW_ANDROID_KEYSTORE_PASSWORD SNW_ANDROID_KEY_ALIAS SNW_ANDROID_KEY_PASSWORD",
      'export CCACHE_BASEDIR="$WORK_DIR"',
      'export CCACHE_MAXSIZE="2G"',
      'export CCACHE_COMPILERCHECK="%compiler% --version"',
      'export CMAKE_C_COMPILER_LAUNCHER="ccache"',
      'export CMAKE_CXX_COMPILER_LAUNCHER="ccache"',
      '(cd "$WORK_DIR/apps/mobile/android" && ./gradlew :app:assembleRelease --no-daemon --build-cache --init-script "$SIGNING_TMP/signing.init.gradle" -PreactNativeArchitectures=arm64-v8a)',
      "unset KEYSTORE_B64 SNW_ANDROID_KEYSTORE_FILE SNW_ANDROID_KEYSTORE_PASSWORD SNW_ANDROID_KEY_ALIAS SNW_ANDROID_KEY_PASSWORD",
      'rm -rf "$SIGNING_TMP"',
      'MANIFEST="$WORK_DIR/apps/mobile/android/app/src/main/AndroidManifest.xml"',
      'node -e \'const fs=require("node:fs");const xml=fs.readFileSync(process.argv[1],"utf8");const u=process.argv[2];const m=(n)=>{const t=new RegExp(`<meta-data[^>]*android:name="${n.replaceAll(".","\\\\.")}"[^>]*>`).exec(xml)?.[0];return t?(/android:value="([^"]*)"/.exec(t)?.[1]??null):null;};if(m("expo.modules.updates.ENABLED")!=="true"||m("expo.modules.updates.EXPO_UPDATE_URL")!==u||!(m("expo.modules.updates.CODE_SIGNING_CERTIFICATE")||"").includes("BEGIN CERTIFICATE")){console.error("AndroidManifest.xml OTA verification failed");process.exit(1);}\' "$MANIFEST" "$T3CODE_MOBILE_OTA_URL"',
      'APK="$WORK_DIR/apps/mobile/android/app/build/outputs/apk/release/app-release.apk"',
      'APKSIGNER="$(ls -d "$ANDROID_HOME"/build-tools/*/apksigner | sort -V | tail -1)"',
      '"$APKSIGNER" verify --verbose "$APK"',
      'if "$APKSIGNER" verify --print-certs "$APK" | grep -q "CN=Android Debug"; then echo "APK signed with debug key" >&2; exit 1; fi',
      'cp "$APK" "$OUT_DIR/snow-code-$VERSION-android-arm64.apk"',
    );
  }

  return `${lines.join("\n")}\n`;
}

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

const readDesktopVersion = Effect.fn("snowNativeRelease.readDesktopVersion")(function* (
  workspaceRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pkgPath = path.join(workspaceRoot, "apps/desktop/package.json");
  const raw = yield* fs.readFileString(pkgPath).pipe(
    Effect.mapError(
      (cause) =>
        new NativeReleaseError({
          code: "IoError",
          detail: `Failed to read ${pkgPath}.`,
          cause,
        }),
    ),
  );
  const pkg = yield* decodeDesktopPackageJson(raw).pipe(
    Effect.mapError(
      (cause) =>
        new NativeReleaseError({
          code: "IoError",
          detail: `Failed to decode version from ${pkgPath}.`,
          cause,
        }),
    ),
  );
  return pkg.version;
});

const runCommand = Effect.fn("snowNativeRelease.runCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly stdinText?: string;
    readonly allowNonZero?: boolean;
  } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.env ? { env: options.env } : {}),
          extendEnv: true,
          ...(options.stdinText !== undefined
            ? { stdin: Stream.make(new TextEncoder().encode(options.stdinText)) }
            : {}),
          forceKillAfter: "5 seconds",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: 3 },
      );
      if (exitCode !== 0 && !options.allowNonZero) {
        return yield* new NativeReleaseError({
          code: "CommandFailed",
          detail: `${command} ${args.join(" ")} exited with code ${exitCode}.\n${stderr.trim() || stdout.trim()}`,
        });
      }
      return { exitCode, stdout, stderr };
    }),
  ).pipe(
    Effect.mapError((error) =>
      isNativeReleaseError(error)
        ? error
        : new NativeReleaseError({
            code: "CommandFailed",
            detail: `Failed to run ${command}: ${String(error)}`,
            cause: error,
          }),
    ),
  );
});

export const sha256File = Effect.fn("snowNativeRelease.sha256File")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(filePath).pipe(
    Effect.mapError(
      (cause) =>
        new NativeReleaseError({
          code: "IoError",
          detail: `Failed to read ${filePath} for SHA-256 verification.`,
          cause,
        }),
    ),
  );
  const digest = yield* Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
});

const readAndroidSigningMaterial = Effect.fn("snowNativeRelease.readAndroidSigningMaterial")(
  function* () {
    const keystoreBase64 = Option.getOrUndefined(
      yield* Config.option(Config.NonEmptyString("SNW_ANDROID_KEYSTORE_BASE64")),
    );
    const keystorePath = Option.getOrUndefined(
      yield* Config.option(Config.NonEmptyString("SNW_ANDROID_KEYSTORE_PATH")),
    );
    const keystorePassword = Option.getOrUndefined(
      Option.map(
        yield* Config.option(Config.Redacted("SNW_ANDROID_KEYSTORE_PASSWORD")),
        Redacted.value,
      ),
    );
    const keyAlias = Option.getOrUndefined(
      yield* Config.option(Config.NonEmptyString("SNW_ANDROID_KEY_ALIAS")),
    );
    const keyPassword = Option.getOrUndefined(
      Option.map(yield* Config.option(Config.Redacted("SNW_ANDROID_KEY_PASSWORD")), Redacted.value),
    );

    if ((!keystoreBase64 && !keystorePath) || !keystorePassword || !keyAlias || !keyPassword) {
      return yield* new NativeReleaseError({
        code: "MissingSigningSecrets",
        detail:
          "Android release signing requires SNW_ANDROID_KEYSTORE_BASE64 (or SNW_ANDROID_KEYSTORE_PATH), SNW_ANDROID_KEYSTORE_PASSWORD, SNW_ANDROID_KEY_ALIAS, and SNW_ANDROID_KEY_PASSWORD in the environment.",
      });
    }
    return {
      keystoreBase64,
      keystorePath,
      keystorePassword,
      keyAlias,
      keyPassword,
    } satisfies AndroidSigningMaterial;
  },
);

const readMobileOtaCertificatePem = Effect.fn("snowNativeRelease.readMobileOtaCertificatePem")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const certPath = Option.getOrUndefined(
      yield* Config.option(Config.NonEmptyString("T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE")),
    );
    const certPemEnv = Option.getOrUndefined(
      yield* Config.option(Config.NonEmptyString("T3CODE_MOBILE_OTA_CODE_SIGNING_CERT_PEM")),
    );
    const rawPem =
      certPemEnv ??
      (certPath
        ? yield* fs.readFileString(certPath).pipe(
            Effect.mapError(
              (cause) =>
                new NativeReleaseError({
                  code: "IoError",
                  detail: `Failed to read mobile OTA certificate at ${certPath}.`,
                  cause,
                }),
            ),
          )
        : "");
    return yield* assertPublicOtaCertificatePem(rawPem);
  },
);

const runLocalBuild = Effect.fn("snowNativeRelease.runLocalBuild")(function* (
  plan: NativeReleasePlan,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const builtFiles: Array<string> = [];
  const otaCertificatePem = yield* readMobileOtaCertificatePem();

  for (const dir of [
    plan.paths.outDir,
    plan.paths.gradleUserHome,
    plan.paths.ccacheDir,
    plan.paths.xcodeCasDir,
    plan.paths.cargoHome,
    plan.paths.tmpDir,
  ]) {
    yield* fs.makeDirectory(dir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new NativeReleaseError({
            code: "IoError",
            detail: `Failed to create directory ${dir}.`,
            cause,
          }),
      ),
    );
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const otaCertDir = yield* fs.makeTempDirectoryScoped({ prefix: "snow-ota-cert-" }).pipe(
        Effect.mapError(
          (cause) =>
            new NativeReleaseError({
              code: "IoError",
              detail: "Failed to create temporary OTA certificate directory.",
              cause,
            }),
        ),
      );
      const otaCertFile = path.join(otaCertDir, "ota-public.pem");
      yield* fs.writeFileString(otaCertFile, otaCertificatePem).pipe(
        Effect.mapError(
          (cause) =>
            new NativeReleaseError({
              code: "IoError",
              detail: `Failed to write public OTA certificate to ${otaCertFile}.`,
              cause,
            }),
        ),
      );

      const baseEnv: Record<string, string> = {
        APP_VARIANT: "production",
        EXPO_NO_GIT_STATUS: "1",
        T3CODE_MOBILE_VERSION: plan.version,
        T3CODE_MOBILE_OTA_URL: plan.ota.url,
        T3CODE_MOBILE_OTA_CHANNEL: plan.ota.channel,
        T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE: otaCertFile,
        T3CODE_MOBILE_OTA_CODE_SIGNING_KEY_ID: plan.ota.keyId,
        GRADLE_USER_HOME: plan.paths.gradleUserHome,
        CCACHE_DIR: plan.paths.ccacheDir,
        CARGO_HOME: plan.paths.cargoHome,
        TMPDIR: plan.paths.tmpDir,
      };

      yield* runCommand("node", ["scripts/update-release-package-versions.ts", plan.version], {
        cwd: plan.paths.workDir,
        env: baseEnv,
      });

      if (plan.selected.ios) {
        yield* Console.log(
          `\n[ios] Building snow-code-${plan.version}-ios-unsigned.ipa locally...`,
        );
        yield* runCommand("rustup", ["target", "add", "aarch64-apple-ios"], {
          cwd: plan.paths.workDir,
          env: baseEnv,
        });
        yield* runCommand("apps/mobile/modules/t3-iroh/scripts/build-iroh.sh", ["ios-device"], {
          cwd: plan.paths.workDir,
          env: baseEnv,
        });
        yield* runCommand("node_modules/.bin/expo", ["prebuild", "--clean", "--platform", "ios"], {
          cwd: path.join(plan.paths.workDir, "apps/mobile"),
          env: baseEnv,
        });

        const iosDir = path.join(plan.paths.workDir, "apps/mobile/ios");
        const entries = yield* fs.readDirectory(iosDir).pipe(
          Effect.mapError(
            (cause) =>
              new NativeReleaseError({
                code: "IoError",
                detail: `Failed to list ${iosDir}.`,
                cause,
              }),
          ),
        );
        const workspace = entries.find((entry) => entry.endsWith(".xcworkspace"));
        if (!workspace) {
          return yield* new NativeReleaseError({
            code: "IoError",
            detail: `No .xcworkspace found in ${iosDir}.`,
          });
        }
        const scheme = workspace.slice(0, -".xcworkspace".length);
        const ipaOut = path.join(plan.paths.outDir, `snow-code-${plan.version}-ios-unsigned.ipa`);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const staging = yield* fs.makeTempDirectoryScoped({ prefix: "snow-ios-archive-" }).pipe(
              Effect.mapError(
                (cause) =>
                  new NativeReleaseError({
                    code: "IoError",
                    detail: "Failed to create iOS archive staging directory.",
                    cause,
                  }),
              ),
            );
            const archivePath = path.join(staging, "SnowCode.xcarchive");
            yield* runCommand(
              "xcodebuild",
              [
                "archive",
                "-workspace",
                workspace,
                "-scheme",
                scheme,
                "-configuration",
                "Release",
                "-sdk",
                "iphoneos",
                "-destination",
                "generic/platform=iOS",
                "-archivePath",
                archivePath,
                "-showBuildTimingSummary",
                "CODE_SIGNING_ALLOWED=NO",
                "COMPILER_INDEX_STORE_ENABLE=NO",
                "DEBUG_INFORMATION_FORMAT=dwarf",
                "COMPILATION_CACHE_ENABLE_CACHING=YES",
                `COMPILATION_CACHE_CAS_PATH=${plan.paths.xcodeCasDir}`,
              ],
              { cwd: iosDir, env: baseEnv },
            );
            const appsDir = path.join(archivePath, "Products/Applications");
            const apps = yield* fs.readDirectory(appsDir).pipe(
              Effect.mapError(
                (cause) =>
                  new NativeReleaseError({
                    code: "IoError",
                    detail: `Failed to inspect ${appsDir}.`,
                    cause,
                  }),
              ),
            );
            const appName = apps.find((entry) => entry.endsWith(".app"));
            if (!appName) {
              return yield* new NativeReleaseError({
                code: "IoError",
                detail: `No .app bundle found inside ${appsDir}.`,
              });
            }
            const payloadDir = path.join(staging, "Payload");
            yield* fs.makeDirectory(payloadDir, { recursive: true }).pipe(
              Effect.mapError(
                (cause) =>
                  new NativeReleaseError({
                    code: "IoError",
                    detail: `Failed to create ${payloadDir}.`,
                    cause,
                  }),
              ),
            );
            yield* runCommand("cp", ["-R", path.join(appsDir, appName), payloadDir]);
            yield* runCommand("rm", ["-f", ipaOut]);
            yield* runCommand("zip", ["-qry", ipaOut, "Payload"], { cwd: staging });

            const verifyDir = path.join(staging, "verify-ota");
            yield* fs.makeDirectory(verifyDir, { recursive: true }).pipe(
              Effect.mapError(
                (cause) =>
                  new NativeReleaseError({
                    code: "IoError",
                    detail: `Failed to create ${verifyDir}.`,
                    cause,
                  }),
              ),
            );
            yield* runCommand("unzip", ["-q", ipaOut, "Payload/*.app/Expo.plist", "-d", verifyDir]);
            const plistPath = path.join(verifyDir, "Payload", appName, "Expo.plist");
            const plistJson = yield* runCommand("plutil", [
              "-convert",
              "json",
              "-o",
              "-",
              plistPath,
            ]);
            yield* verifyIosExpoPlistJson(plistJson.stdout, plan.ota.url);
          }),
        );
        builtFiles.push(ipaOut);
      }

      if (plan.selected.android) {
        yield* Console.log(
          `\n[android] Building snow-code-${plan.version}-android-arm64.apk locally...`,
        );
        const signing = yield* readAndroidSigningMaterial();
        yield* runCommand("rustup", ["target", "add", "aarch64-linux-android"], {
          cwd: plan.paths.workDir,
          env: baseEnv,
        });
        yield* runCommand("apps/mobile/modules/t3-iroh/scripts/build-iroh.sh", ["android"], {
          cwd: plan.paths.workDir,
          env: baseEnv,
        });
        yield* runCommand(
          "node_modules/.bin/expo",
          ["prebuild", "--clean", "--platform", "android", "--no-install"],
          {
            cwd: path.join(plan.paths.workDir, "apps/mobile"),
            env: baseEnv,
          },
        );

        // Effect.scoped guarantees the temporary signing directory (and decoded keystore, if any)
        // is removed on normal exit, build failure, or interruption. No plaintext passwords hit disk.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const signingDir = yield* fs
              .makeTempDirectoryScoped({ prefix: "snow-android-sign-" })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new NativeReleaseError({
                      code: "IoError",
                      detail: "Failed to create scoped Android signing directory.",
                      cause,
                    }),
                ),
              );
            yield* fs.chmod(signingDir, 0o700).pipe(Effect.ignore);

            let keystoreFile = signing.keystorePath;
            if (!keystoreFile && signing.keystoreBase64) {
              keystoreFile = path.join(signingDir, "release.jks");
              const decoded = Buffer.from(signing.keystoreBase64, "base64");
              yield* fs.writeFile(keystoreFile, decoded).pipe(
                Effect.mapError(
                  (cause) =>
                    new NativeReleaseError({
                      code: "IoError",
                      detail: `Failed to write ephemeral keystore to ${keystoreFile}.`,
                      cause,
                    }),
                ),
              );
              yield* fs.chmod(keystoreFile, 0o600).pipe(Effect.ignore);
            }

            const initScriptPath = path.join(signingDir, "signing.init.gradle");
            yield* fs.writeFileString(initScriptPath, buildGradleSigningInitScript()).pipe(
              Effect.mapError(
                (cause) =>
                  new NativeReleaseError({
                    code: "IoError",
                    detail: `Failed to write ${initScriptPath}.`,
                    cause,
                  }),
              ),
            );

            yield* runCommand(
              "./gradlew",
              [
                ":app:assembleRelease",
                "--no-daemon",
                "--build-cache",
                "--init-script",
                initScriptPath,
                "-PreactNativeArchitectures=arm64-v8a",
              ],
              {
                cwd: path.join(plan.paths.workDir, "apps/mobile/android"),
                env: {
                  ...baseEnv,
                  CCACHE_BASEDIR: plan.paths.workDir,
                  CCACHE_MAXSIZE: "2G",
                  CCACHE_COMPILERCHECK: "%compiler% --version",
                  CMAKE_C_COMPILER_LAUNCHER: "ccache",
                  CMAKE_CXX_COMPILER_LAUNCHER: "ccache",
                  SNW_ANDROID_KEYSTORE_FILE: keystoreFile,
                  SNW_ANDROID_KEYSTORE_PASSWORD: signing.keystorePassword,
                  SNW_ANDROID_KEY_ALIAS: signing.keyAlias,
                  SNW_ANDROID_KEY_PASSWORD: signing.keyPassword,
                },
              },
            );
          }),
        );

        const manifestPath = path.join(
          plan.paths.workDir,
          "apps/mobile/android/app/src/main/AndroidManifest.xml",
        );
        const manifestXml = yield* fs.readFileString(manifestPath).pipe(
          Effect.mapError(
            (cause) =>
              new NativeReleaseError({
                code: "OtaVerificationFailed",
                detail: `Failed to read AndroidManifest.xml at ${manifestPath}.`,
                cause,
              }),
          ),
        );
        yield* verifyAndroidManifestXml(manifestXml, plan.ota.url);

        const apkSrc = path.join(
          plan.paths.workDir,
          "apps/mobile/android/app/build/outputs/apk/release/app-release.apk",
        );
        const apkOut = path.join(plan.paths.outDir, `snow-code-${plan.version}-android-arm64.apk`);
        yield* fs.copyFile(apkSrc, apkOut).pipe(
          Effect.mapError(
            (cause) =>
              new NativeReleaseError({
                code: "IoError",
                detail: `Failed to copy built APK from ${apkSrc} to ${apkOut}.`,
                cause,
              }),
          ),
        );
        builtFiles.push(apkOut);
      }

      return builtFiles;
    }),
  );
});

const runMacminiBuild = Effect.fn("snowNativeRelease.runMacminiBuild")(function* (
  plan: NativeReleasePlan,
  localWorkspaceRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let stdinPayload = "";

  if (plan.selected.android) {
    const signing = yield* readAndroidSigningMaterial();
    let keystoreB64 = signing.keystoreBase64;
    if (!keystoreB64 && signing.keystorePath) {
      const bytes = yield* fs.readFile(signing.keystorePath).pipe(
        Effect.mapError(
          (cause) =>
            new NativeReleaseError({
              code: "IoError",
              detail: `Failed to read keystore at ${signing.keystorePath}.`,
              cause,
            }),
        ),
      );
      keystoreB64 = Buffer.from(bytes).toString("base64");
    }
    stdinPayload = `${[
      keystoreB64 ?? "",
      signing.keystorePassword,
      signing.keyAlias,
      signing.keyPassword,
    ].join("\n")}\n`;
  }

  const otaCertificatePem = yield* readMobileOtaCertificatePem();
  const remoteScript = buildRemoteBuildScript(plan, { otaCertificatePem });
  yield* Console.log(
    `\n[macmini] Running remote build on ${plan.sshTarget}:${plan.remoteDir} (ref ${plan.ref})...`,
  );
  // Pass script as an argument to `bash -c` while streaming any signing payload via stdin,
  // so secrets never appear in ssh argv or on disk.
  const result = yield* runCommand("ssh", [plan.sshTarget, "bash", "-c", remoteScript], {
    stdinText: stdinPayload,
  });
  if (result.stdout.trim()) yield* Console.log(result.stdout.trimEnd());

  const localOutDir = path.join(localWorkspaceRoot, "out", "native-release", plan.version);
  yield* fs.makeDirectory(localOutDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new NativeReleaseError({
          code: "IoError",
          detail: `Failed to create local staging directory ${localOutDir}.`,
          cause,
        }),
    ),
  );

  const pulledFiles: Array<string> = [];
  for (const artifactName of plan.expectedArtifacts) {
    const remoteArtifact = `${plan.sshTarget}:${plan.paths.outDir}/${artifactName}`;
    const localArtifact = path.join(localOutDir, artifactName);
    yield* Console.log(`[macmini] Fetching ${artifactName} → ${localArtifact}`);
    yield* runCommand("scp", [remoteArtifact, localArtifact]);
    pulledFiles.push(localArtifact);
  }
  return pulledFiles;
});

const verifyAndUploadToRelease = Effect.fn("snowNativeRelease.verifyAndUploadToRelease")(function* (
  plan: NativeReleasePlan,
  artifactPaths: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tag = plan.tag;
  if (!tag) {
    return yield* new NativeReleaseError({
      code: "InvalidOptions",
      detail: "--upload requires --tag snw-vX.Y.Z.",
    });
  }

  const viewResult = yield* runCommand("gh", [
    "release",
    "view",
    tag,
    "--repo",
    plan.repo,
    "--json",
    "isDraft,url,assets",
  ]);
  const release = yield* decodeGhReleaseView(viewResult.stdout).pipe(
    Effect.mapError(
      (cause) =>
        new NativeReleaseError({
          code: "CommandFailed",
          detail: `Failed to parse gh release view output for ${tag}.`,
          cause,
        }),
    ),
  );

  if (!release.isDraft && !plan.allowPublished) {
    return yield* new NativeReleaseError({
      code: "ReleasePublished",
      detail: `Release ${tag} is already published. Refusing to modify it without --allow-published.`,
    });
  }

  const updates: Array<{ readonly filename: string; readonly sha256: string }> = [];
  for (const artifactPath of artifactPaths) {
    const filename = path.basename(artifactPath);
    const sha256 = yield* sha256File(artifactPath);
    updates.push({ filename, sha256 });
    yield* Console.log(`[sha256] ${sha256}  ${filename}`);
  }

  yield* Effect.scoped(
    Effect.gen(function* () {
      const stageDir = yield* fs.makeTempDirectoryScoped({ prefix: "snow-release-sums-" }).pipe(
        Effect.mapError(
          (cause) =>
            new NativeReleaseError({
              code: "IoError",
              detail: "Failed to create temporary checksum directory.",
              cause,
            }),
        ),
      );

      let existingSums = "";
      const hasRemoteSums = release.assets.some((asset) => asset.name === "SHA256SUMS");
      if (hasRemoteSums) {
        const existingPath = path.join(stageDir, "existing-SHA256SUMS");
        yield* runCommand("gh", [
          "release",
          "download",
          tag,
          "--repo",
          plan.repo,
          "--pattern",
          "SHA256SUMS",
          "--output",
          existingPath,
        ]);
        existingSums = yield* fs.readFileString(existingPath).pipe(
          Effect.mapError(
            (cause) =>
              new NativeReleaseError({
                code: "IoError",
                detail: `Failed to read downloaded SHA256SUMS at ${existingPath}.`,
                cause,
              }),
          ),
        );
      }

      const mergedSums = mergeSha256Sums(existingSums, updates);
      const parsedMerged = parseSha256Sums(mergedSums);
      for (const item of updates) {
        if (parsedMerged.get(item.filename) !== item.sha256) {
          return yield* new NativeReleaseError({
            code: "ChecksumMismatch",
            detail: `Merged SHA256SUMS entry mismatch for ${item.filename}.`,
          });
        }
      }

      const mergedPath = path.join(stageDir, "SHA256SUMS");
      yield* fs.writeFileString(mergedPath, mergedSums).pipe(
        Effect.mapError(
          (cause) =>
            new NativeReleaseError({
              code: "IoError",
              detail: `Failed to write merged ${mergedPath}.`,
              cause,
            }),
        ),
      );

      yield* Console.log(
        `\n[upload] Uploading ${artifactPaths.length} artifact(s) + merged SHA256SUMS to ${plan.repo}@${tag}...`,
      );
      yield* runCommand("gh", [
        "release",
        "upload",
        tag,
        ...artifactPaths,
        mergedPath,
        "--repo",
        plan.repo,
        "--clobber",
      ]);
      yield* Console.log(`[upload] Done: ${release.url ?? tag}`);
    }),
  );
});

const runDryRun = Effect.fn("snowNativeRelease.runDryRun")(function* (plan: NativeReleasePlan) {
  yield* Console.log("=== Snow Native Release Plan (DRY RUN) ===");
  yield* Console.log(
    `Host:           ${plan.host}${plan.host === "macmini" ? ` (ssh: ${plan.sshTarget})` : ""}`,
  );
  yield* Console.log(
    `Platform:       ${plan.platform} (ios=${plan.selected.ios}, android=${plan.selected.android})`,
  );
  yield* Console.log(`Version / Tag:  ${plan.version}${plan.tag ? ` (${plan.tag})` : " (no tag)"}`);
  yield* Console.log(`Git ref:        ${plan.ref}`);
  yield* Console.log(`Work dir:       ${plan.paths.workDir}`);
  yield* Console.log(`Output dir:     ${plan.paths.outDir}`);
  yield* Console.log(`Cache root:     ${plan.paths.cacheRoot}`);
  yield* Console.log(`Artifacts:      ${plan.expectedArtifacts.join(", ")}`);
  yield* Console.log(
    `Signing safety: Gradle init-script reads SNW_ANDROID_* from memory; scoped 0700 temp dir cleaned on exit; gradle.properties untouched.`,
  );
  yield* Console.log(
    `Upload:         ${plan.upload ? `YES → ${plan.repo}@${plan.tag} (SHA256 verified + SHA256SUMS merged, --clobber)` : "NO (build only)"}`,
  );

  const probeScript = buildToolchainProbeScript({
    diskPath: plan.host === "macmini" ? plan.remoteDir : plan.paths.workDir,
    selected: plan.selected,
    checkMount: plan.host === "macmini",
  });

  yield* Console.log(`\n=== Checking ${plan.host} toolchain & disk ===`);
  const probe =
    plan.host === "macmini"
      ? yield* runCommand(
          "ssh",
          ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", plan.sshTarget, "bash", "-s"],
          {
            stdinText: probeScript,
            allowNonZero: true,
          },
        )
      : yield* runCommand("bash", ["-s"], {
          cwd: plan.paths.workDir,
          stdinText: probeScript,
          allowNonZero: true,
        });

  if (probe.stdout.trim()) yield* Console.log(probe.stdout.trimEnd());
  if (probe.stderr.trim()) yield* Console.log(probe.stderr.trimEnd());
  if (probe.exitCode !== 0) {
    yield* Console.log(
      `[dry-run] Probe exited with code ${probe.exitCode} (review missing tools or SSH connectivity above).`,
    );
  }
});

export const executeNativeRelease = Effect.fn("snowNativeRelease.execute")(function* (input: {
  readonly platform: NativePlatform;
  readonly host: BuildHost;
  readonly sshTarget: string;
  readonly remoteDir: string;
  readonly repo: string;
  readonly ref: string;
  readonly tag: Option.Option<string>;
  readonly upload: boolean;
  readonly allowPublished: boolean;
  readonly dryRun: boolean;
}) {
  const workspaceRoot = yield* RepoRoot;
  const fallbackVersion = yield* readDesktopVersion(workspaceRoot);
  const otaUrl = Option.getOrUndefined(
    yield* Config.option(Config.NonEmptyString("T3CODE_MOBILE_OTA_URL")),
  );
  const otaChannel = Option.getOrUndefined(
    yield* Config.option(Config.NonEmptyString("T3CODE_MOBILE_OTA_CHANNEL")),
  );
  const otaKeyId = Option.getOrUndefined(
    yield* Config.option(Config.NonEmptyString("T3CODE_MOBILE_OTA_CODE_SIGNING_KEY_ID")),
  );
  const plan = yield* buildReleasePlan({
    platform: input.platform,
    host: input.host,
    sshTarget: input.sshTarget,
    remoteDir: input.remoteDir,
    repo: input.repo,
    ref: input.ref,
    tag: Option.getOrUndefined(input.tag),
    fallbackVersion,
    upload: input.upload,
    allowPublished: input.allowPublished,
    dryRun: input.dryRun,
    workspaceRoot,
    ...(otaUrl ? { otaUrl } : {}),
    ...(otaChannel ? { otaChannel } : {}),
    ...(otaKeyId ? { otaKeyId } : {}),
  });

  if (plan.dryRun) {
    yield* runDryRun(plan);
    return;
  }

  const artifacts =
    plan.host === "macmini"
      ? yield* runMacminiBuild(plan, workspaceRoot)
      : yield* runLocalBuild(plan);

  for (const artifact of artifacts) {
    const hash = yield* sha256File(artifact);
    yield* Console.log(`[built] ${artifact}\n        sha256: ${hash}`);
  }

  if (plan.upload) {
    yield* verifyAndUploadToRelease(plan, artifacts);
  }
});

const command = Command.make(
  "snow-native-release",
  {
    platform: Flag.Literals("platform", NativePlatform.literals).pipe(
      Flag.withDescription("Native platform(s) to build: ios, android, or both."),
      Flag.withDefault("both" as const),
    ),
    host: Flag.Literals("host", BuildHost.literals).pipe(
      Flag.withDescription(
        "Build host: local (this Mac) or macmini (remote over SSH on /Volumes/970pro-1T).",
      ),
      Flag.withDefault("local" as const),
    ),
    sshTarget: Flag.String("ssh-target").pipe(
      Flag.withDescription(
        "SSH host alias for --host macmini (defaults to SNOW_MACMINI_SSH or 'macmini').",
      ),
      Flag.optional,
    ),
    remoteDir: Flag.String("remote-dir").pipe(
      Flag.withDescription("Remote external-volume workspace for --host macmini."),
      Flag.optional,
    ),
    repo: Flag.String("repo").pipe(
      Flag.withDescription("Target GitHub repository in owner/name form."),
      Flag.withDefault(DEFAULT_REPO),
    ),
    ref: Flag.String("ref").pipe(
      Flag.withDescription("Git ref to build on macmini (defaults to --tag or origin/main)."),
      Flag.optional,
    ),
    tag: Flag.String("tag").pipe(
      Flag.withSchema(ReleaseTagSchema),
      Flag.withDescription("Release tag (snw-vX.Y.Z). Required when --upload is set."),
      Flag.optional,
    ),
    upload: Flag.Boolean("upload").pipe(
      Flag.withDescription(
        "Verify SHA-256, merge SHA256SUMS, and upload artifacts to the GitHub Release.",
      ),
      Flag.withDefault(false),
    ),
    allowPublished: Flag.Boolean("allow-published").pipe(
      Flag.withDescription("Allow --upload to update a non-draft release."),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Print the full build/upload plan and check toolchain + disk without building or uploading.",
      ),
      Flag.withDefault(false),
    ),
  },
  ({ platform, host, sshTarget, remoteDir, repo, ref, tag, upload, allowPublished, dryRun }) =>
    Effect.gen(function* () {
      const envSshTarget = Option.getOrUndefined(
        yield* Config.option(Config.NonEmptyString("SNOW_MACMINI_SSH")),
      );
      const envRemoteDir = Option.getOrUndefined(
        yield* Config.option(Config.NonEmptyString("SNOW_MACMINI_DIR")),
      );
      const resolvedTag = Option.getOrUndefined(tag);
      const resolvedRef = Option.getOrUndefined(ref) ?? resolvedTag ?? "origin/main";
      yield* executeNativeRelease({
        platform,
        host,
        sshTarget: Option.getOrUndefined(sshTarget) ?? envSshTarget ?? DEFAULT_MACMINI_SSH,
        remoteDir: Option.getOrUndefined(remoteDir) ?? envRemoteDir ?? DEFAULT_MACMINI_DIR,
        repo,
        ref: resolvedRef,
        tag,
        upload,
        allowPublished,
        dryRun,
      });
    }),
).pipe(
  Command.withDescription(
    "Build Snow Code iOS IPA / Android APK locally or on Mac mini (/Volumes/970pro-1T) and optionally upload to GitHub Releases.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
