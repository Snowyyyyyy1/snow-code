#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  type BuiltPlatformOtaPackage,
  OtaChannel,
  type OtaPlatform,
  OtaPlatformTarget,
  SnowOtaFileError,
  buildPlatformOtaPackage,
  channelToAppVariant,
  expandPlatforms,
  normalizeBaseUrl,
} from "./lib/snow-ota.ts";

export interface ResolvedMobileRuntimeInfo {
  readonly platform: OtaPlatform;
  readonly runtimeVersion: string;
  readonly fingerprintSourceCount: number | null;
  readonly expoClient: Readonly<Record<string, unknown>>;
}

export interface SnowOtaPublishResult {
  readonly channel: OtaChannel;
  readonly baseUrl: string;
  readonly outDir: string;
  readonly dryRun: boolean;
  readonly elapsedMs: number;
  readonly packages: ReadonlyArray<
    BuiltPlatformOtaPackage & { readonly fingerprintSourceCount: number | null }
  >;
}

export class SnowOtaConfigError extends Schema.TaggedError<SnowOtaConfigError>()(
  "SnowOtaConfigError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class SnowOtaSubprocessError extends Schema.TaggedError<SnowOtaSubprocessError>()(
  "SnowOtaSubprocessError",
  {
    step: Schema.String,
    exitCode: Schema.Number,
    stderr: Schema.String,
  },
) {
  override get message(): string {
    const detail = this.stderr.trim();
    return detail
      ? `${this.step} failed (exit ${this.exitCode}): ${detail}`
      : `${this.step} failed (exit ${this.exitCode}).`;
  }
}

const ResolvedRuntimePayloadSchema = Schema.Struct({
  runtimeVersion: Schema.NonEmptyString,
  fingerprintSourceCount: Schema.NullOr(Schema.Number),
  expoClient: Schema.Record(Schema.String, Schema.Unknown),
});
const decodeResolvedRuntimePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ResolvedRuntimePayloadSchema),
);
const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

const runSubprocess = Effect.fn("snowOta.runSubprocess")(function* (
  step: string,
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [stdout, stderr, exitCode] = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd: options.cwd,
          env: options.env,
          extendEnv: true,
        }),
      );
      return yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: 3 },
      );
    }),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new SnowOtaSubprocessError({
          step,
          exitCode: 1,
          stderr: String(cause),
        }),
    ),
  );

  if (exitCode !== 0) {
    return yield* new SnowOtaSubprocessError({
      step,
      exitCode,
      stderr: stderr || stdout,
    });
  }
  return { stdout, stderr };
});

export const resolveMobileRuntimeInfo = Effect.fn("snowOta.resolveMobileRuntimeInfo")(function* (
  mobileDir: string,
  channel: OtaChannel,
  platform: OtaPlatform,
  runtimeVersionOverride: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const appVariant = channelToAppVariant(channel);

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "snow-ota-runtime-" });
      const resultFile = path.join(tempDir, "runtime.json");
      const resolverScript = [
        'const fs = require("node:fs");',
        'const { getConfig } = require("expo/config");',
        'const { resolveRuntimeVersionAsync } = require("expo-updates/utils/build/resolveRuntimeVersionAsync");',
        "const [projectRoot, platform, outFile, override] = process.argv.slice(1);",
        "(async () => {",
        "  const { exp } = getConfig(projectRoot, { isPublicConfig: true, skipSDKVersionRequirement: true });",
        "  if (override) {",
        "    fs.writeFileSync(outFile, JSON.stringify({ runtimeVersion: override, fingerprintSourceCount: null, expoClient: exp }));",
        "    return;",
        "  }",
        '  const resolved = await resolveRuntimeVersionAsync(projectRoot, platform, {}, { workflowOverride: "managed" });',
        "  if (!resolved.runtimeVersion) {",
        '    throw new Error("Could not resolve runtimeVersion for " + platform);',
        "  }",
        "  fs.writeFileSync(outFile, JSON.stringify({",
        "    runtimeVersion: resolved.runtimeVersion,",
        "    fingerprintSourceCount: resolved.fingerprintSources ? resolved.fingerprintSources.length : null,",
        "    expoClient: exp,",
        "  }));",
        "})().catch((err) => { console.error(err?.stack ?? String(err)); process.exit(1); });",
      ].join("\n");

      yield* runSubprocess(
        `resolve runtimeVersion (${platform})`,
        "node",
        ["-e", resolverScript, mobileDir, platform, resultFile, runtimeVersionOverride ?? ""],
        {
          cwd: mobileDir,
          env: {
            APP_VARIANT: appVariant,
            EXPO_NO_TYPESCRIPT_SETUP: "1",
          },
        },
      );

      const raw = yield* fs.readFileString(resultFile).pipe(
        Effect.mapError(
          (cause) =>
            new SnowOtaFileError({
              operation: "read resolved runtimeVersion",
              targetPath: resultFile,
              cause,
            }),
        ),
      );
      const parsed = yield* decodeResolvedRuntimePayload(raw).pipe(
        Effect.mapError(
          (cause) =>
            new SnowOtaConfigError({
              reason: `Invalid runtimeVersion payload for ${platform}: ${String(cause)}`,
            }),
        ),
      );

      return {
        platform,
        runtimeVersion: parsed.runtimeVersion,
        fingerprintSourceCount: parsed.fingerprintSourceCount,
        expoClient: parsed.expoClient,
      } satisfies ResolvedMobileRuntimeInfo;
    }),
  );
});

const resolvePrivateKeyPem = Effect.fn("snowOta.resolvePrivateKeyPem")(function* (
  privateKeyPathFlag: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const envPath = yield* Config.option(Config.NonEmptyString("SNOW_OTA_PRIVATE_KEY_PATH")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const keyPath = privateKeyPathFlag ?? Option.getOrUndefined(envPath);
  if (keyPath) {
    const resolvedPath = path.resolve(keyPath);
    return yield* fs.readFileString(resolvedPath).pipe(
      Effect.mapError(
        (cause) =>
          new SnowOtaFileError({
            operation: "read OTA private key",
            targetPath: resolvedPath,
            cause,
          }),
      ),
    );
  }

  const envPem = yield* Config.option(Config.NonEmptyString("SNOW_OTA_PRIVATE_KEY_PEM")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  return Option.getOrUndefined(envPem);
});

export interface PublishSnowOtaOptions {
  readonly channel: OtaChannel;
  readonly platform: OtaPlatformTarget;
  readonly baseUrl: string | undefined;
  readonly outDir: string | undefined;
  readonly dryRun: boolean;
  readonly privateKeyPath: string | undefined;
  readonly keyId: string;
  readonly runtimeVersion: string | undefined;
}

export const publishSnowOta = Effect.fn("snowOta.publish")(function* (
  options: PublishSnowOtaOptions,
) {
  const startedAtMs = yield* Clock.currentTimeMillis;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const mobileDir = path.join(repoRoot, "apps/mobile");
  const platforms = expandPlatforms(options.platform);
  const appVariant = channelToAppVariant(options.channel);

  const envBaseUrl = yield* Config.option(Config.NonEmptyString("SNOW_OTA_BASE_URL")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const rawBaseUrl =
    options.baseUrl ??
    Option.getOrUndefined(envBaseUrl) ??
    (options.dryRun ? "https://ota.example.com" : undefined);
  if (!rawBaseUrl) {
    return yield* new SnowOtaConfigError({
      reason: "Missing --base-url (or SNOW_OTA_BASE_URL). Pass --dry-run to use a placeholder.",
    });
  }
  const baseUrl = yield* normalizeBaseUrl(rawBaseUrl);
  const privateKeyPem = yield* resolvePrivateKeyPem(options.privateKeyPath);

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const exportDir = yield* fs.makeTempDirectoryScoped({ prefix: "snow-ota-export-" });
      const resolvedOutDir = options.outDir
        ? path.resolve(options.outDir)
        : options.dryRun
          ? yield* fs.makeTempDirectoryScoped({ prefix: "snow-ota-dry-run-" })
          : path.join(mobileDir, "dist-ota");

      const runtimeInfos = yield* Effect.forEach(platforms, (platform) =>
        resolveMobileRuntimeInfo(mobileDir, options.channel, platform, options.runtimeVersion),
      );

      const expoBin = path.join(mobileDir, "node_modules/.bin/expo");
      const exportArgs = [
        "export",
        "--output-dir",
        exportDir,
        ...(options.platform === "all"
          ? ["--platform", "ios", "--platform", "android"]
          : ["--platform", options.platform]),
      ];

      yield* runSubprocess(`expo export (${options.platform})`, expoBin, exportArgs, {
        cwd: mobileDir,
        env: {
          APP_VARIANT: appVariant,
          EXPO_NO_TYPESCRIPT_SETUP: "1",
        },
      });

      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const packages: Array<
        BuiltPlatformOtaPackage & { readonly fingerprintSourceCount: number | null }
      > = [];

      for (const info of runtimeInfos) {
        const built = yield* buildPlatformOtaPackage({
          exportDir,
          outDir: resolvedOutDir,
          channel: options.channel,
          platform: info.platform,
          runtimeVersion: info.runtimeVersion,
          baseUrl,
          expoClient: info.expoClient,
          privateKeyPem,
          keyId: options.keyId,
          createdAt,
        });
        packages.push({
          ...built,
          fingerprintSourceCount: info.fingerprintSourceCount,
        });
      }

      const channelDir = path.join(resolvedOutDir, options.channel);
      const latestSummaryPath = path.join(channelDir, "latest.json");
      const latestSummary = {
        channel: options.channel,
        createdAt,
        baseUrl,
        signed: privateKeyPem !== undefined,
        platforms: Object.fromEntries(
          packages.map((pkg) => [
            pkg.platform,
            {
              runtimeVersion: pkg.runtimeVersion,
              fingerprintSourceCount: pkg.fingerprintSourceCount,
              updateId: pkg.updateId,
              manifestUrl: `${baseUrl}/${options.channel}/${pkg.runtimeVersion}/${pkg.platform}/manifest.json`,
              bundleSizeBytes: pkg.bundleSizeBytes,
              assetCount: pkg.assetCount,
              signed: pkg.signed,
            },
          ]),
        ),
      };
      const latestSummaryJson = yield* encodePrettyJson(latestSummary).pipe(
        Effect.mapError(
          (cause) =>
            new SnowOtaFileError({
              operation: "encode latest.json",
              targetPath: latestSummaryPath,
              cause,
            }),
        ),
      );
      yield* fs.writeFileString(latestSummaryPath, `${latestSummaryJson}\n`).pipe(
        Effect.mapError(
          (cause) =>
            new SnowOtaFileError({
              operation: "write latest.json",
              targetPath: latestSummaryPath,
              cause,
            }),
        ),
      );

      const elapsedMs = (yield* Clock.currentTimeMillis) - startedAtMs;
      return {
        channel: options.channel,
        baseUrl,
        outDir: resolvedOutDir,
        dryRun: options.dryRun,
        elapsedMs,
        packages,
      } satisfies SnowOtaPublishResult;
    }),
  );
});

const printPublishSummary = Effect.fn("snowOta.printSummary")(function* (
  result: SnowOtaPublishResult,
  keepOutDir: boolean,
) {
  const modeLabel = result.dryRun ? "DRY-RUN" : "READY";
  yield* Console.log(
    `[snow-ota] ${modeLabel} channel=${result.channel} elapsed=${(result.elapsedMs / 1000).toFixed(2)}s`,
  );
  yield* Console.log(`[snow-ota] baseUrl=${result.baseUrl}`);
  yield* Console.log(
    `[snow-ota] outDir=${result.outDir}${result.dryRun && !keepOutDir ? " (temp, cleaned on exit)" : ""}`,
  );
  for (const pkg of result.packages) {
    const bundleKb = (pkg.bundleSizeBytes / 1024).toFixed(1);
    const sourcesNote =
      pkg.fingerprintSourceCount !== null
        ? ` (${pkg.fingerprintSourceCount} fingerprint sources)`
        : "";
    yield* Console.log(
      `[snow-ota] ${pkg.platform}: runtimeVersion=${pkg.runtimeVersion}${sourcesNote} updateId=${pkg.updateId} bundle=${bundleKb}KB assets=${pkg.assetCount} signed=${pkg.signed}`,
    );
  }
});

const command = Command.make(
  "snow-ota-publish",
  {
    channel: Flag.Literals("channel", OtaChannel.literals).pipe(
      Flag.withDescription("Target OTA release channel (prod or preview)."),
      Flag.withDefault("prod" as const),
    ),
    platform: Flag.Literals("platform", OtaPlatformTarget.literals).pipe(
      Flag.withDescription("Target platform (ios, android, or all)."),
      Flag.withDefault("all" as const),
    ),
    baseUrl: Flag.String("base-url").pipe(
      Flag.withDescription("Public HTTPS base URL hosting the static OTA directory."),
      Flag.optional,
    ),
    outDir: Flag.String("out-dir").pipe(
      Flag.withDescription("Output directory for generated Expo Updates Protocol v1 files."),
      Flag.optional,
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Run full export and manifest verification without deploying."),
      Flag.withDefault(false),
    ),
    privateKeyPath: Flag.String("private-key-path").pipe(
      Flag.withDescription("Path to RSA private key PEM for expo-signature code signing."),
      Flag.optional,
    ),
    keyId: Flag.String("key-id").pipe(
      Flag.withDescription("Code signing keyid matching app.config.ts codeSigningMetadata.keyid."),
      Flag.withDefault("main"),
    ),
    runtimeVersion: Flag.String("runtime-version").pipe(
      Flag.withDescription("Override computed fingerprint runtimeVersion (debugging only)."),
      Flag.optional,
    ),
  },
  ({ channel, platform, baseUrl, outDir, dryRun, privateKeyPath, keyId, runtimeVersion }) =>
    publishSnowOta({
      channel,
      platform,
      baseUrl: Option.getOrUndefined(baseUrl),
      outDir: Option.getOrUndefined(outDir),
      dryRun,
      privateKeyPath: Option.getOrUndefined(privateKeyPath),
      keyId,
      runtimeVersion: Option.getOrUndefined(runtimeVersion),
    }).pipe(Effect.flatMap((result) => printPublishSummary(result, Option.isSome(outDir)))),
).pipe(
  Command.withDescription(
    "Export Snow Code mobile bundles and build a self-hosted Expo Updates Protocol v1 directory.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
