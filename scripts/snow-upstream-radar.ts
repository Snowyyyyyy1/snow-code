// Snow Code's upstream sync radar: inspects commits, zero-checkout merge conflicts,
// SQLite migrations, and native mobile fingerprint inputs between base and target refs.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { git, gitLines } from "./check-changed.ts";

export type CommitCategory = "feat" | "perf" | "fix" | "other";
export type MobileRolloutVerdict = "ota" | "native-rebuild";

export interface RadarCommit {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly category: CommitCategory;
}

export interface UpstreamRadarReport {
  readonly base: string;
  readonly target: string;
  readonly baseSha: string;
  readonly targetSha: string;
  readonly commitCount: number;
  readonly commits: ReadonlyArray<RadarCommit>;
  readonly counts: Readonly<Record<CommitCategory, number>>;
  readonly conflicts: ReadonlyArray<string>;
  readonly migrations: {
    readonly required: boolean;
    readonly files: ReadonlyArray<string>;
  };
  readonly mobileNative: {
    readonly requiresNativeRebuild: boolean;
    readonly iosVerdict: MobileRolloutVerdict;
    readonly androidVerdict: MobileRolloutVerdict;
    readonly files: ReadonlyArray<string>;
    readonly iosFiles: ReadonlyArray<string>;
    readonly androidFiles: ReadonlyArray<string>;
  };
}

const MIGRATION_FILE =
  /^apps\/server\/src\/persistence\/Migrations\/(?!.*\.test\.[cm]?[jt]sx?$).+\.[cm]?[jt]s$/;

const NATIVE_SHARED_PATTERNS = [
  /^apps\/mobile\/plugins\//,
  /^apps\/mobile\/app\.config\.ts$/,
  /^apps\/mobile\/fingerprint\.config\.js$/,
  /^apps\/mobile\/package\.json$/,
  /^native\/iroh-direct\//,
];

const NATIVE_IOS_ONLY_PATTERNS = [
  /^native\/apple-speech\//,
  /^apps\/mobile\/modules\/[^/]+\/ios\//,
  /^apps\/mobile\/modules\/[^/]+\/[^/]+\.podspec$/,
];

const NATIVE_ANDROID_ONLY_PATTERNS = [/^apps\/mobile\/modules\/[^/]+\/android\//];

const NATIVE_MODULE_SHARED = /^apps\/mobile\/modules\//;
const NATIVE_MODULE_TEST = /^apps\/mobile\/modules\/[^/]+\/tests\//;

export function categorizeCommitSubject(subject: string): CommitCategory {
  if (/^feat(?:\([^)]+\))?!?:/.test(subject)) return "feat";
  if (/^perf(?:\([^)]+\))?!?:/.test(subject)) return "perf";
  if (/^fix(?:\([^)]+\))?!?:/.test(subject)) return "fix";
  return "other";
}

export function classifyRolloutSignals(changedFiles: ReadonlyArray<string>) {
  const migrationFiles: Array<string> = [];
  const iosFiles: Array<string> = [];
  const androidFiles: Array<string> = [];

  for (const file of changedFiles) {
    if (MIGRATION_FILE.test(file)) {
      migrationFiles.push(file);
    }

    if (NATIVE_MODULE_TEST.test(file)) continue;

    if (NATIVE_SHARED_PATTERNS.some((pattern) => pattern.test(file))) {
      iosFiles.push(file);
      androidFiles.push(file);
      continue;
    }
    if (NATIVE_IOS_ONLY_PATTERNS.some((pattern) => pattern.test(file))) {
      iosFiles.push(file);
      continue;
    }
    if (NATIVE_ANDROID_ONLY_PATTERNS.some((pattern) => pattern.test(file))) {
      androidFiles.push(file);
      continue;
    }
    if (NATIVE_MODULE_SHARED.test(file)) {
      iosFiles.push(file);
      androidFiles.push(file);
    }
  }

  const allNativeFiles = [...new Set([...iosFiles, ...androidFiles])].sort();
  const sortedIos = [...new Set(iosFiles)].sort();
  const sortedAndroid = [...new Set(androidFiles)].sort();
  const sortedMigrations = [...new Set(migrationFiles)].sort();

  return {
    migrations: {
      required: sortedMigrations.length > 0,
      files: sortedMigrations,
    },
    mobileNative: {
      requiresNativeRebuild: allNativeFiles.length > 0,
      iosVerdict: (sortedIos.length > 0 ? "native-rebuild" : "ota") as MobileRolloutVerdict,
      androidVerdict: (sortedAndroid.length > 0 ? "native-rebuild" : "ota") as MobileRolloutVerdict,
      files: allNativeFiles,
      iosFiles: sortedIos,
      androidFiles: sortedAndroid,
    },
  };
}

export function parseMergeTreeConflicts(stdout: string, exitCode: number): ReadonlyArray<string> {
  if (exitCode === 0) return [];
  const lines = stdout.split(/\r?\n/);
  // Line 0 is the merge-tree OID; subsequent non-empty lines before the first blank line are conflicted paths.
  const conflicts: Array<string> = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim() ?? "";
    if (line === "") break;
    conflicts.push(line);
  }
  return [...new Set(conflicts)].sort();
}

const runMergeTree = Effect.fn("snowUpstreamRadar.runMergeTree")(function* (
  root: string,
  base: string,
  target: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [stdout, stderr, exitCode] = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "git",
          ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, target],
          { cwd: root },
        ),
      );
      const [out, err, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return [out, err, Number(code)] as const;
    }),
  );

  if (exitCode !== 0 && exitCode !== 1) {
    return yield* Effect.fail(
      `snow-upstream-radar: git merge-tree failed (exit ${exitCode}): ${stderr.trim()}`,
    );
  }
  return parseMergeTreeConflicts(stdout, exitCode);
});

const fetchTargetRef = Effect.fn("snowUpstreamRadar.fetchTargetRef")(function* (
  root: string,
  target: string,
) {
  const slash = target.indexOf("/");
  if (slash <= 0 || slash === target.length - 1) return;
  const remote = target.slice(0, slash);
  const branch = target.slice(slash + 1);
  yield* git(root, ["fetch", "-q", remote, branch]).pipe(
    Effect.mapError(
      (error) => `snow-upstream-radar: failed to fetch ${remote}/${branch}: ${error}`,
    ),
  );
});

export const analyzeUpstreamRadar = Effect.fn("snowUpstreamRadar.analyze")(function* (options: {
  readonly root: string;
  readonly base: string;
  readonly target: string;
  readonly fetch: boolean;
}) {
  if (options.fetch) {
    yield* fetchTargetRef(options.root, options.target);
  }

  const baseSha = (yield* git(options.root, ["rev-parse", options.base])).toString().trim();
  const targetSha = (yield* git(options.root, ["rev-parse", options.target])).toString().trim();

  const logLines = yield* gitLines(options.root, [
    "log",
    "--format=%H\x1f%s",
    `${options.base}..${options.target}`,
  ]);

  const counts: Record<CommitCategory, number> = { feat: 0, perf: 0, fix: 0, other: 0 };
  const commits: Array<RadarCommit> = [];
  for (const line of logLines) {
    const sep = line.indexOf("\x1f");
    if (sep <= 0) continue;
    const sha = line.slice(0, sep);
    const subject = line.slice(sep + 1);
    const category = categorizeCommitSubject(subject);
    counts[category] += 1;
    commits.push({ sha, shortSha: sha.slice(0, 10), subject, category });
  }

  // Three-dot diff lists only what target changed since its merge base with base, excluding fork-only edits.
  const changedFiles = yield* gitLines(options.root, [
    "diff",
    "--name-only",
    "--no-renames",
    `${options.base}...${options.target}`,
  ]);
  const conflicts = yield* runMergeTree(options.root, options.base, options.target);
  const signals = classifyRolloutSignals(changedFiles);

  return {
    base: options.base,
    target: options.target,
    baseSha,
    targetSha,
    commitCount: commits.length,
    commits,
    counts,
    conflicts,
    ...signals,
  } satisfies UpstreamRadarReport;
});

export function formatRadarReport(report: UpstreamRadarReport): string {
  const lines: Array<string> = [
    `Snow Upstream Radar: ${report.base} (${report.baseSha.slice(0, 10)}) .. ${report.target} (${report.targetSha.slice(0, 10)})`,
    `Commits: ${report.commitCount} total (feat: ${report.counts.feat}, perf: ${report.counts.perf}, fix: ${report.counts.fix}, other: ${report.counts.other})`,
  ];

  if (report.commitCount > 0) {
    lines.push("");
    for (const category of ["feat", "perf", "fix", "other"] as const) {
      const bucket = report.commits.filter((commit) => commit.category === category);
      if (bucket.length === 0) continue;
      lines.push(`  [${category}] (${bucket.length})`);
      for (const commit of bucket) {
        lines.push(`    ${commit.shortSha} ${commit.subject}`);
      }
    }
  }

  lines.push("");
  if (report.conflicts.length === 0) {
    lines.push("Merge preview (merge-tree): CLEAN (0 conflicts)");
  } else {
    lines.push(`Merge preview (merge-tree): ${report.conflicts.length} conflicting file(s)`);
    for (const file of report.conflicts) {
      lines.push(`  - ${file}`);
    }
  }

  lines.push("");
  lines.push("Rollout signals:");
  if (report.migrations.required) {
    lines.push(
      `  SQLite migrations: YES (${report.migrations.files.length} file(s)) — upgrade MacBook + Mac mini servers together`,
    );
    for (const file of report.migrations.files) {
      lines.push(`    - ${file}`);
    }
  } else {
    lines.push("  SQLite migrations: none (servers can upgrade independently)");
  }

  const iosLabel =
    report.mobileNative.iosVerdict === "ota"
      ? "OTA OK (30s pnpm run mobile:ota:publish)"
      : `NATIVE IPA REBUILD REQUIRED (${report.mobileNative.iosFiles.length} fingerprint input(s))`;
  const androidLabel =
    report.mobileNative.androidVerdict === "ota"
      ? "OTA OK"
      : `NATIVE APK REBUILD REQUIRED (${report.mobileNative.androidFiles.length} fingerprint input(s))`;
  lines.push(`  Mobile iOS: ${iosLabel}`);
  lines.push(`  Mobile Android: ${androidLabel}`);
  for (const file of report.mobileNative.files) {
    lines.push(`    - ${file}`);
  }

  return lines.join("\n");
}

const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const radarCommand = Command.make(
  "snow-upstream-radar",
  {
    base: Flag.String("base").pipe(
      Flag.withDescription("Base ref representing Snow Code's current main."),
      Flag.withDefault("origin/main"),
    ),
    target: Flag.String("target").pipe(
      Flag.withDescription("Upstream ref to inspect."),
      Flag.withDefault("upstream/main"),
    ),
    noFetch: Flag.Boolean("no-fetch").pipe(
      Flag.withDescription("Skip fetching the target ref (for offline or test runs)."),
      Flag.withDefault(false),
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Print machine-readable JSON output."),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const report = yield* analyzeUpstreamRadar({
        root,
        base: input.base,
        target: input.target,
        fetch: !input.noFetch,
      });
      const output = input.json ? yield* encodePrettyJson(report) : formatRadarReport(report);
      yield* Console.log(output);
    }).pipe(
      Effect.catch((error) =>
        Console.error(String(error)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
      ),
    ),
).pipe(
  Command.withDescription(
    "Preview upstream commits, zero-checkout merge conflicts, SQLite migrations, and mobile OTA vs native rebuild signals.",
  ),
);

if (import.meta.main) {
  Command.run(radarCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
