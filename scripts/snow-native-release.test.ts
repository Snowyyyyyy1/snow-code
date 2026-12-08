import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  mergeSha256Sums,
  parseSha256Sums,
  renderReleaseNotes,
  resolveReleaseTargets,
} from "../.github/scripts/snow-release-targets.cjs";
import {
  assertPublicOtaCertificatePem,
  buildGradleSigningInitScript,
  buildReleasePlan,
  buildRemoteBuildScript,
  buildToolchainProbeScript,
  DEFAULT_MACMINI_DIR,
  DEFAULT_MACMINI_SSH,
  DEFAULT_MOBILE_OTA_CHANNEL,
  DEFAULT_MOBILE_OTA_URL,
  DEFAULT_REPO,
  resolveHostPaths,
  resolveSelectedPlatforms,
  sha256File,
  verifyAndroidManifestXml,
  verifyIosExpoPlistJson,
} from "./snow-native-release.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const HASH_D = "d".repeat(64);

describe("snow-release workflow target filtering", () => {
  it("keeps snw-v* tag pushes building every target", () => {
    assert.deepStrictEqual(
      resolveReleaseTargets({ eventName: "push", targets: "desktop-cli", skipMobile: true }),
      {
        targets: "all",
        buildDesktopCli: true,
        buildAndroid: true,
        buildIos: true,
      },
    );
  });

  it("supports all, desktop-cli, mobile, ios, and android targets on workflow_dispatch", () => {
    assert.deepStrictEqual(
      resolveReleaseTargets({ eventName: "workflow_dispatch", targets: "all" }),
      {
        targets: "all",
        buildDesktopCli: true,
        buildAndroid: true,
        buildIos: true,
      },
    );
    assert.deepStrictEqual(
      resolveReleaseTargets({ eventName: "workflow_dispatch", targets: "desktop-cli" }),
      {
        targets: "desktop-cli",
        buildDesktopCli: true,
        buildAndroid: false,
        buildIos: false,
      },
    );
    assert.deepStrictEqual(
      resolveReleaseTargets({ eventName: "workflow_dispatch", targets: "mobile" }),
      {
        targets: "mobile",
        buildDesktopCli: false,
        buildAndroid: true,
        buildIos: true,
      },
    );
    assert.deepStrictEqual(
      resolveReleaseTargets({ eventName: "workflow_dispatch", targets: "ios" }),
      {
        targets: "ios",
        buildDesktopCli: false,
        buildAndroid: false,
        buildIos: true,
      },
    );
    assert.deepStrictEqual(
      resolveReleaseTargets({ eventName: "workflow_dispatch", targets: "android" }),
      {
        targets: "android",
        buildDesktopCli: false,
        buildAndroid: true,
        buildIos: false,
      },
    );
  });

  it("lets skip_mobile=true disable mobile jobs on all", () => {
    assert.deepStrictEqual(
      resolveReleaseTargets({
        eventName: "workflow_dispatch",
        targets: "all",
        skipMobile: "true",
      }),
      {
        targets: "all",
        buildDesktopCli: true,
        buildAndroid: false,
        buildIos: false,
      },
    );
  });

  it("rejects conflicting skip_mobile=true with mobile-only targets", () => {
    assert.throws(
      () =>
        resolveReleaseTargets({
          eventName: "workflow_dispatch",
          targets: "ios",
          skipMobile: true,
        }),
      /No release targets selected/,
    );
  });

  it("rejects unknown targets", () => {
    assert.throws(
      () => resolveReleaseTargets({ eventName: "workflow_dispatch", targets: "windows" }),
      /Unsupported release targets/,
    );
  });
});

describe("SHA256SUMS merge and release notes", () => {
  it("merges new native hashes into existing desktop/CLI SHA256SUMS deterministically", () => {
    const existing = [
      `${HASH_A}  Snow-Code-0.3.0-arm64.dmg`,
      `${HASH_B}  snow-code-0.3.0-ios-unsigned.ipa`,
      "",
    ].join("\n");

    const merged = mergeSha256Sums(existing, [
      { filename: "snow-code-0.3.0-android-arm64.apk", sha256: HASH_C.toUpperCase() },
      { filename: "snow-code-0.3.0-ios-unsigned.ipa", sha256: HASH_D },
    ]);

    assert.strictEqual(
      merged,
      [
        `${HASH_A}  Snow-Code-0.3.0-arm64.dmg`,
        `${HASH_C}  snow-code-0.3.0-android-arm64.apk`,
        `${HASH_D}  snow-code-0.3.0-ios-unsigned.ipa`,
        "",
      ].join("\n"),
    );

    const parsed = parseSha256Sums(merged);
    assert.strictEqual(parsed.get("Snow-Code-0.3.0-arm64.dmg"), HASH_A);
    assert.strictEqual(parsed.get("snow-code-0.3.0-android-arm64.apk"), HASH_C);
    assert.strictEqual(parsed.get("snow-code-0.3.0-ios-unsigned.ipa"), HASH_D);
  });

  it("rejects invalid digests, path separators, and SHA256SUMS self-entries", () => {
    assert.throws(
      () => mergeSha256Sums("", [{ filename: "a.apk", sha256: "not-a-hash" }]),
      /Invalid SHA-256 digest/,
    );
    assert.throws(
      () => mergeSha256Sums("", [{ filename: "../a.apk", sha256: HASH_A }]),
      /Invalid release asset filename/,
    );
    assert.throws(
      () => mergeSha256Sums("", [{ filename: "SHA256SUMS", sha256: HASH_A }]),
      /SHA256SUMS must not be listed inside itself/,
    );
  });

  it("renders release notes dynamically for partial desktop-cli builds without failing", () => {
    const notes = renderReleaseNotes({
      tag: "snw-v0.3.0",
      sha: "1234567890abcdef",
      assetNames: [
        "Snow-Code-0.3.0-arm64.dmg",
        "snw-0.3.0.tgz",
        "snw-0.3.0-darwin-arm64.tar.gz",
        "SHA256SUMS",
      ],
    });
    assert.include(notes, "Snow-Code-0.3.0-arm64.dmg");
    assert.include(notes, "snw-0.3.0.tgz");
    assert.include(notes, "unsigned and not notarized");
    assert.notInclude(notes, ".apk");
    assert.notInclude(notes, ".ipa");
  });

  it("renders signed and notarized macOS release notes when enabled", () => {
    const notarizedNotes = renderReleaseNotes({
      tag: "snw-v0.3.0",
      sha: "1234567890abcdef",
      assetNames: ["Snow-Code-0.3.0-arm64.dmg", "latest-mac.yml"],
      macosSigned: true,
      macosNotarized: true,
    });
    assert.include(notarizedNotes, "Signed with Developer ID and notarized by Apple.");
    assert.notInclude(notarizedNotes, "com.apple.quarantine");

    const signedOnlyNotes = renderReleaseNotes({
      tag: "snw-v0.3.0",
      sha: "1234567890abcdef",
      assetNames: ["Snow-Code-0.3.0-arm64.dmg"],
      macosSigned: true,
      macosNotarized: false,
    });
    assert.include(signedOnlyNotes, "Signed with Developer ID (not notarized).");
  });
});

const WorkflowStep = Schema.Struct({
  name: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  run: Schema.optional(Schema.String),
});
const WorkflowJob = Schema.Struct({
  name: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  steps: Schema.Array(WorkflowStep),
});
const ReleaseWorkflow = Schema.Struct({
  env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  jobs: Schema.Record(Schema.String, WorkflowJob),
});
const decodeReleaseWorkflow = Schema.decodeEffect(fromYaml(ReleaseWorkflow));

it.layer(NodeServices.layer)("snow-release workflow YAML", (it) => {
  it.effect("validates snow-release.yml Apple signing, notarization, and updater assets", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const yamlText = yield* fs.readFileString(
        path.join(repoRoot, ".github/workflows/snow-release.yml"),
      );
      const workflow = yield* decodeReleaseWorkflow(yamlText);

      assert.notProperty(workflow.env ?? {}, "T3CODE_DESKTOP_SIGNED");

      const desktopJob = workflow.jobs.desktop_dmg;
      assert.isDefined(desktopJob);
      assert.equal(desktopJob.name, "macOS arm64 DMG");
      const buildDmgStep = desktopJob.steps.find((step) => step.name === "Build DMG");
      assert.isDefined(buildDmgStep);
      for (const secretVar of [
        "CSC_LINK",
        "CSC_KEY_PASSWORD",
        "APPLE_API_KEY",
        "APPLE_API_KEY_ID",
        "APPLE_API_ISSUER",
        "APPLE_TEAM_ID",
      ]) {
        assert.property(buildDmgStep.env ?? {}, secretVar);
      }
      assert.include(buildDmgStep.run ?? "", "--signed");
      assert.include(buildDmgStep.run ?? "", "umask 077");

      const collectStep = desktopJob.steps.find(
        (step) => step.name === "Collect desktop artifacts",
      );
      assert.isDefined(collectStep);
      assert.include(collectStep.run ?? "", "release/*.dmg");
      assert.include(collectStep.run ?? "", "release/*.zip");
      assert.include(collectStep.run ?? "", "release/*.blockmap");
      assert.include(collectStep.run ?? "", "release/*-mac.yml");

      const cliJob = workflow.jobs.cli_archive;
      assert.isDefined(cliJob);
      const importCertStep = cliJob.steps.find(
        (step) => step.name === "Import macOS signing certificate for the CLI archive",
      );
      assert.isDefined(importCertStep);
      assert.property(importCertStep.env ?? {}, "CSC_LINK");
      assert.property(importCertStep.env ?? {}, "CSC_KEY_PASSWORD");
      assert.include(importCertStep.run ?? "", "T3CODE_CLI_MAC_SIGN_IDENTITY");

      const buildCliStep = cliJob.steps.find((step) => step.name === "Build CLI archive");
      assert.isDefined(buildCliStep);
      assert.property(buildCliStep.env ?? {}, "APPLE_API_KEY");
      assert.property(buildCliStep.env ?? {}, "APPLE_API_KEY_ID");
      assert.property(buildCliStep.env ?? {}, "APPLE_API_ISSUER");
      assert.include(buildCliStep.run ?? "", "umask 077");

      const cliCleanupStep = cliJob.steps.find(
        (step) => step.name === "Cleanup macOS signing material",
      );
      assert.isDefined(cliCleanupStep);
      assert.include(cliCleanupStep.if ?? "", "always()");
      assert.include(cliCleanupStep.run ?? "", "security delete-keychain");

      const androidJob = workflow.jobs.android_apk;
      assert.isDefined(androidJob);
      assert.include(String(androidJob.env?.T3CODE_MOBILE_OTA_URL ?? ""), DEFAULT_MOBILE_OTA_URL);
      assert.include(
        String(androidJob.env?.T3CODE_MOBILE_OTA_CHANNEL ?? ""),
        DEFAULT_MOBILE_OTA_CHANNEL,
      );
      const androidCertStep = androidJob.steps.find(
        (step) => step.name === "Configure OTA public signing certificate",
      );
      assert.isDefined(androidCertStep);
      assert.include(androidCertStep.run ?? "", "PRIVATE KEY");
      assert.include(androidCertStep.run ?? "", "T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE");
      const androidVerifyOta = androidJob.steps.find(
        (step) => step.name === "Verify Android OTA configuration",
      );
      assert.isDefined(androidVerifyOta);
      assert.include(androidVerifyOta.run ?? "", "expo.modules.updates.ENABLED");
      assert.include(androidVerifyOta.run ?? "", "AndroidManifest.xml");

      const iosJob = workflow.jobs.ios_ipa;
      assert.isDefined(iosJob);
      assert.include(String(iosJob.env?.T3CODE_MOBILE_OTA_URL ?? ""), DEFAULT_MOBILE_OTA_URL);
      assert.include(
        String(iosJob.env?.T3CODE_MOBILE_OTA_CHANNEL ?? ""),
        DEFAULT_MOBILE_OTA_CHANNEL,
      );
      const iosCertStep = iosJob.steps.find(
        (step) => step.name === "Configure OTA public signing certificate",
      );
      assert.isDefined(iosCertStep);
      assert.include(iosCertStep.run ?? "", "PRIVATE KEY");
      assert.include(iosCertStep.run ?? "", "T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE");
      const iosVerifyOta = iosJob.steps.find((step) => step.name === "Verify iOS OTA Expo.plist");
      assert.isDefined(iosVerifyOta);
      assert.include(iosVerifyOta.run ?? "", "EXUpdatesEnabled");
      assert.include(iosVerifyOta.run ?? "", "EXUpdatesURL");
      assert.include(iosVerifyOta.run ?? "", "EXUpdatesCodeSigningCertificate");
    }),
  );
});

describe("snow-native-release planning and security guarantees", () => {
  it("maps platform selection and macmini external-volume cache paths", () => {
    assert.deepStrictEqual(resolveSelectedPlatforms("ios"), { ios: true, android: false });
    assert.deepStrictEqual(resolveSelectedPlatforms("android"), { ios: false, android: true });
    assert.deepStrictEqual(resolveSelectedPlatforms("both"), { ios: true, android: true });

    const paths = resolveHostPaths({
      host: "macmini",
      workspaceRoot: "/Users/dev/snow-code",
      remoteDir: DEFAULT_MACMINI_DIR,
      version: "0.3.0",
    });
    assert.strictEqual(paths.workDir, "/Volumes/970pro-1T/snw-bench/repo");
    assert.strictEqual(paths.gradleUserHome, "/Volumes/970pro-1T/snw-bench/caches/gradle");
    assert.strictEqual(paths.xcodeCasDir, "/Volumes/970pro-1T/snw-bench/caches/xcode-cas");
    assert.strictEqual(paths.ccacheDir, "/Volumes/970pro-1T/snw-bench/caches/ccache");
  });

  it.effect("requires --tag when --upload is enabled", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        buildReleasePlan({
          platform: "ios",
          host: "local",
          sshTarget: DEFAULT_MACMINI_SSH,
          remoteDir: DEFAULT_MACMINI_DIR,
          repo: DEFAULT_REPO,
          ref: "origin/main",
          tag: undefined,
          fallbackVersion: "0.3.0",
          upload: true,
          allowPublished: false,
          dryRun: false,
          workspaceRoot: "/tmp/snow-code",
        }),
      );
      assert.strictEqual(error.code, "InvalidOptions");
      assert.include(error.detail, "--upload requires --tag");
    }),
  );

  it.effect("refuses non-/Volumes remoteDir for macmini so internal SSD stays clean", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        buildReleasePlan({
          platform: "both",
          host: "macmini",
          sshTarget: DEFAULT_MACMINI_SSH,
          remoteDir: "/Users/snowyy/snw-bench",
          repo: DEFAULT_REPO,
          ref: "origin/main",
          tag: "snw-v0.3.0",
          fallbackVersion: "0.3.0",
          upload: false,
          allowPublished: false,
          dryRun: true,
          workspaceRoot: "/tmp/snow-code",
        }),
      );
      assert.strictEqual(error.code, "InvalidOptions");
      assert.include(error.detail, "/Volumes/");
    }),
  );

  it.effect(
    "generates memory-only Gradle signing init script and cleanup trap on remote builds",
    () =>
      Effect.gen(function* () {
        const initScript = buildGradleSigningInitScript();
        assert.include(initScript, 'System.getenv("SNW_ANDROID_KEYSTORE_PASSWORD")');
        assert.include(initScript, 'System.getenv("SNW_ANDROID_KEY_PASSWORD")');
        assert.notInclude(initScript, "gradle.properties");

        const plan = yield* buildReleasePlan({
          platform: "both",
          host: "macmini",
          sshTarget: DEFAULT_MACMINI_SSH,
          remoteDir: DEFAULT_MACMINI_DIR,
          repo: DEFAULT_REPO,
          ref: "snw-v0.3.0",
          tag: "snw-v0.3.0",
          fallbackVersion: "0.2.0",
          upload: true,
          allowPublished: false,
          dryRun: false,
          workspaceRoot: "/tmp/snow-code",
        });
        const remoteScript = buildRemoteBuildScript(plan, {
          otaCertificatePem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
        });
        assert.include(remoteScript, `T3CODE_MOBILE_OTA_URL='${DEFAULT_MOBILE_OTA_URL}'`);
        assert.include(remoteScript, `T3CODE_MOBILE_OTA_CHANNEL='${DEFAULT_MOBILE_OTA_CHANNEL}'`);
        assert.include(remoteScript, "T3CODE_MOBILE_OTA_CODE_SIGNING_CERTIFICATE");
        assert.include(remoteScript, "EXUpdatesEnabled");
        assert.include(remoteScript, "expo.modules.updates.ENABLED");
        assert.include(remoteScript, 'chmod 700 "$SIGNING_TMP"');
        assert.include(remoteScript, 'chmod 600 "$SIGNING_TMP/release.jks"');
        assert.include(remoteScript, "trap cleanup_remote EXIT INT TERM");
        assert.include(remoteScript, "unset KEYSTORE_B64 SNW_ANDROID_KEYSTORE_FILE");
        assert.notInclude(remoteScript, "gradle.properties");

        const probe = buildToolchainProbeScript({
          diskPath: DEFAULT_MACMINI_DIR,
          selected: plan.selected,
          checkMount: true,
        });
        assert.include(probe, "external volume");
        assert.include(probe, "xcodebuild");
        assert.include(probe, "ANDROID_NDK_HOME");
      }),
  );

  it.effect(
    "validates public OTA certs and post-build iOS Expo.plist & AndroidManifest.xml assertions",
    () =>
      Effect.gen(function* () {
        const publicPem = "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqh\n-----END CERTIFICATE-----";
        assert.strictEqual(yield* assertPublicOtaCertificatePem(publicPem), `${publicPem}\n`);

        const privateKeyErr = yield* Effect.flip(
          assertPublicOtaCertificatePem(
            "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----",
          ),
        );
        assert.strictEqual(privateKeyErr.code, "OtaVerificationFailed");

        yield* verifyIosExpoPlistJson(
          JSON.stringify({
            EXUpdatesEnabled: true,
            EXUpdatesURL: DEFAULT_MOBILE_OTA_URL,
            EXUpdatesCodeSigningCertificate: publicPem,
          }),
          DEFAULT_MOBILE_OTA_URL,
        );
        const disabledIos = yield* Effect.flip(
          verifyIosExpoPlistJson(
            JSON.stringify({
              EXUpdatesEnabled: false,
              EXUpdatesURL: DEFAULT_MOBILE_OTA_URL,
              EXUpdatesCodeSigningCertificate: publicPem,
            }),
            DEFAULT_MOBILE_OTA_URL,
          ),
        );
        assert.strictEqual(disabledIos.code, "OtaVerificationFailed");

        const missingCertIos = yield* Effect.flip(
          verifyIosExpoPlistJson(
            JSON.stringify({
              EXUpdatesEnabled: 1,
              EXUpdatesURL: DEFAULT_MOBILE_OTA_URL,
              EXUpdatesCodeSigningCertificate: "",
            }),
            DEFAULT_MOBILE_OTA_URL,
          ),
        );
        assert.strictEqual(missingCertIos.code, "OtaVerificationFailed");

        const validAndroidManifest = `
        <manifest>
          <application>
            <meta-data android:name="expo.modules.updates.ENABLED" android:value="true"/>
            <meta-data android:name="expo.modules.updates.EXPO_UPDATE_URL" android:value="${DEFAULT_MOBILE_OTA_URL}"/>
            <meta-data android:name="expo.modules.updates.CODE_SIGNING_CERTIFICATE" android:value="${publicPem}"/>
          </application>
        </manifest>
      `;
        yield* verifyAndroidManifestXml(validAndroidManifest, DEFAULT_MOBILE_OTA_URL);

        const disabledAndroid = yield* Effect.flip(
          verifyAndroidManifestXml(
            validAndroidManifest.replace('android:value="true"', 'android:value="false"'),
            DEFAULT_MOBILE_OTA_URL,
          ),
        );
        assert.strictEqual(disabledAndroid.code, "OtaVerificationFailed");
      }),
  );
});

it.layer(NodeServices.layer)("snow-native-release sha256File", (it) => {
  it.effect("hashes a file identically to standard SHA-256", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "snow-sha256-test-" });
        const file = path.join(dir, "sample.txt");
        yield* fs.writeFileString(file, "snow-code\n");
        const digest = yield* sha256File(file);
        // sha256("snow-code\n")
        assert.strictEqual(
          digest,
          "47398259dd0f842e3d0cbe9e6fa0047ea95b474adac7f7c17f2fe0e0c6652ea8",
        );
      }),
    ),
  );
});
