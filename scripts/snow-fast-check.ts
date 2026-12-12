// Snow Code's local pre-push check: cheap checks of the changed files within a wall
// budget; Snow CI runs the full suite. Usage: docs/operations/snow-ci.md.
// A step still running at the budget is stopped and reported DEFERRED → CI, not failed.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { planSnowCi } from "../.github/scripts/snow-ci-plan.cjs";
import { vitePlusCommand } from "./check-changed-command.ts";
import { comparisonBase, docReaderTests, git, gitLines, splitTests } from "./check-changed.ts";

export const BUDGET_SECONDS = 120;
export const CI_BUDGET_SECONDS = 600;
export const MAX_TESTS = 15;
export const CONCURRENCY = 3;
export const GATE_CONCURRENCY = 4;

const CODE = /\.(?:[cm]?[jt]sx?|astro)$/;
const TEST = /\.test\.[cm]?[jt]sx?$/;
const I18N_CHANGED =
  /^(apps\/(web|mobile|mobile-nitro|marketing)\/|packages\/(client-runtime|contracts)\/)|gt\.config\.json$|\/i18n\//;

export type FastOutcome = "pass" | "FAIL" | "DEFERRED";

export interface FastStep<R> {
  readonly name: string;
  readonly run: Effect.Effect<{ readonly ok: boolean; readonly output: string }, never, R>;
}

// The budget is wall time for the whole run, not per step: a step that starts late
// gets only what is left. Interrupting a step closes its process scope, which kills it.
export const runWithinBudget = Effect.fn("snowFastCheck.runWithinBudget")(function* <R>(
  steps: ReadonlyArray<FastStep<R>>,
  options: { readonly concurrency: number; readonly budgetSeconds: number },
) {
  const deadline = (yield* Clock.currentTimeMillis) + options.budgetSeconds * 1000;
  return yield* Effect.forEach(
    steps,
    (step) =>
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const left = deadline - started;
        const result =
          left > 0
            ? yield* Effect.timeoutOption(step.run, `${left} millis`)
            : Option.none<{ readonly ok: boolean; readonly output: string }>();
        const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
        const outcome: FastOutcome = Option.match(result, {
          onNone: () => "DEFERRED",
          onSome: ({ ok }) => (ok ? "pass" : "FAIL"),
        });
        const time = outcome === "DEFERRED" ? "budget spent → CI" : `${seconds.toFixed(1)}s`;
        yield* Console.log(`\n> ${step.name}  ${outcome}  ${time}`);
        const output = Option.getOrUndefined(result)?.output.trimEnd();
        if (output) yield* Console.log(output);
        return { name: step.name, outcome, time };
      }),
    { concurrency: options.concurrency },
  );
});

// Files a merge changed beyond both parents: conflict resolutions and fork-side
// edits made during the merge. Upstream's own changes were tested upstream and run in CI.
// Before the merge commit exists, the index stands in for it: a path counts when the
// index differs from HEAD and from MERGE_HEAD, or is still unmerged.
export const mergeChangedFiles = Effect.fn("snowFastCheck.mergeChangedFiles")(function* (
  root: string,
) {
  const lines = (...args: Array<string>) => gitLines(root, args);
  const pending = yield* git(root, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  const local = [
    ...(yield* lines("diff", "--name-only", "--no-renames")),
    ...(yield* lines("ls-files", "--others", "--exclude-standard")),
  ];
  if (pending) {
    const vsHead = yield* lines("diff", "--cached", "--name-only", "--no-renames", "HEAD");
    const vsTheirs = new Set(
      yield* lines("diff", "--cached", "--name-only", "--no-renames", "MERGE_HEAD"),
    );
    const unmerged = yield* lines("diff", "--name-only", "--diff-filter=U");
    return [
      ...new Set([...vsHead.filter((file) => vsTheirs.has(file)), ...unmerged, ...local]),
    ].sort();
  }
  const parents = (yield* lines("rev-list", "--parents", "-n", "1", "HEAD"))[0]?.split(" ") ?? [];
  if (parents.length < 3) {
    return yield* Effect.fail(
      "snow-fast-check: --merge needs a merge in progress or a merge commit at HEAD.",
    );
  }
  const combined = yield* lines("diff-tree", "-c", "-r", "--no-commit-id", "--name-only", "HEAD");
  return [...new Set([...combined, ...local])].sort();
});

// The deepest workspace package whose directory holds the file. Dependents are CI's job.
export const owningPackages = (
  files: ReadonlyArray<string>,
  packages: ReadonlyArray<{ readonly name: string; readonly dir: string }>,
) => {
  const owners = new Set<string>();
  for (const file of files) {
    const owner = packages
      .filter((pkg) => file.startsWith(`${pkg.dir}/`))
      .sort((a, b) => b.dir.length - a.dir.length)[0];
    if (owner) owners.add(owner.name);
  }
  return [...owners].sort();
};

// Changed test files first, then the ones beside a changed source file; the rest go to CI.
export const capTests = (
  tests: ReadonlyArray<string>,
  changed: ReadonlySet<string>,
  limit = MAX_TESTS,
) => {
  const ordered = [...new Set(tests)].sort(
    (a, b) => Number(changed.has(b)) - Number(changed.has(a)) || a.localeCompare(b),
  );
  if (limit <= 0) return { run: ordered, deferred: [] as Array<string> };
  return { run: ordered.slice(0, limit), deferred: ordered.slice(limit) };
};

const fastCheck = Effect.fn("snowFastCheck")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly merge: boolean;
  readonly gate: boolean;
  readonly ci: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const inRoot = (file: string) => path.join(root, file);
  const started = yield* Clock.currentTimeMillis;
  const strict = input.gate || input.ci;
  const budgetSeconds = input.ci ? CI_BUDGET_SECONDS : BUDGET_SECONDS;
  const concurrency = input.gate || input.ci ? GATE_CONCURRENCY : CONCURRENCY;

  let files: Array<string>;
  if (input.merge) {
    files = yield* mergeChangedFiles(root);
    yield* Console.log(
      `snow-fast-check: ${files.length} files the merge changed beyond both parents`,
    );
  } else {
    const { ref, base } = yield* comparisonBase(root, input.ref);
    files = [
      ...new Set([
        ...(yield* gitLines(root, ["diff", "--name-only", "--no-renames", base, "--"])),
        ...(yield* gitLines(root, ["ls-files", "--others", "--exclude-standard"])),
      ]),
    ].sort();
    yield* Console.log(
      `snow-fast-check: ${files.length} files since ${base.slice(0, 12)} (${ref})`,
    );
  }
  if (files.length === 0) {
    yield* Console.log("snow-fast-check: nothing to check.");
    return true;
  }

  const present = yield* Effect.filter(files, (file) => fs.exists(inRoot(file)));
  const code = present.filter((file) => CODE.test(file));
  const packages = readWorkspace();
  const owners = owningPackages(present, packages);
  const plan = planSnowCi(files, packages, false);
  // --ci checks every dependent package; local --gate and default check owning packages for ~3s speed.
  const typecheckTargets = input.ci ? plan.affected : owners;

  const tests = new Set(code.filter((file) => TEST.test(file)));
  for (const file of code) {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file).replace(CODE, "")}.`;
    for (const entry of yield* fs.readDirectory(inRoot(dir))) {
      if (entry.startsWith(prefix) && TEST.test(entry)) tests.add(path.join(dir, entry));
    }
  }
  for (const test of docReaderTests(files)) tests.add(test);
  const capped = capTests([...tests], new Set(code), input.ci ? 0 : MAX_TESTS);
  const { vitestTests, nodeTests } = splitTests(capped.run);

  // Run as plain `node scripts/...`, so vp is not on PATH as it is under `vp run`.
  const env = {
    PATH: [
      inRoot("node_modules/.bin"),
      ...Option.toArray(yield* Config.option(Config.String("PATH"))),
    ].join(platform === "win32" ? ";" : ":"),
    ...(process.stdout.isTTY ? { FORCE_COLOR: "1" } : {}),
  };
  const vp = (args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [command, commandArgs] = vitePlusCommand(args, platform);
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, commandArgs, {
            cwd: root,
            env,
            extendEnv: true,
            forceKillAfter: "5 seconds",
          }),
        );
        const [output, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
          { concurrency: 2 },
        );
        return { ok: exitCode === 0, output };
      }),
    ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));
  const step = (name: string, args: ReadonlyArray<string>) => ({ name, run: vp(args) });

  const graphql = [
    "apps/server",
    "packages/issue-tracker-linear",
    "packages/source-control-github",
  ].filter((dir) => files.some((file) => file.startsWith(`${dir}/`)));

  // A change that reaches every package checks the whole workspace, root files included.
  const checkDirs = packages
    .filter((pkg) => typecheckTargets.includes(pkg.name))
    .map((pkg) => pkg.dir);
  const checkPaths =
    checkDirs.length === packages.length
      ? []
      : [...checkDirs, ...code.filter((file) => !checkDirs.some((dir) => file.startsWith(`${dir}/`)))];

  const steps: Array<FastStep<never>> = [
    ...(present.length > 0
      ? [step("format", ["fmt", "--check", "--no-error-on-unmatched-pattern", ...present])]
      : []),
    ...(code.length > 0 || typecheckTargets.length > 0
      ? [
          // Lint rules, type errors and the Effect rules in one pass, as upstream's
          // check:changed runs them: only the effect-tsgo build of Oxlint has the Effect rules.
          step(`check (${typecheckTargets.join(", ") || "changed files"})`, [
            "exec",
            "effect-tsgo",
            "vp",
            "check",
            "--no-fmt",
            "--no-error-on-unmatched-pattern",
            ...checkPaths,
          ]),
        ]
      : []),
    ...graphql.map((dir) =>
      step(`graphql (${dir})`, ["run", "--filter", `./${dir}`, "generate", "--check"]),
    ),
    ...(strict && files.some((file) => I18N_CHANGED.test(file))
      ? [step("i18n", ["run", "i18n:check"])]
      : []),
    ...(input.ci && plan.outputs.knip ? [step("knip", ["run", "knip:check"])] : []),
    ...(vitestTests.length > 0
      ? [
          step(`test (${vitestTests.length} files)`, [
            "test",
            "run",
            "--passWithNoTests",
            ...vitestTests,
          ]),
        ]
      : []),
    ...(nodeTests.length > 0
      ? [step(`node --test (${nodeTests.length} files)`, ["exec", "node", "--test", ...nodeTests])]
      : []),
  ];

  const results = yield* runWithinBudget(steps, {
    concurrency,
    budgetSeconds,
  });
  const wall = (((yield* Clock.currentTimeMillis) - started) / 1000).toFixed(1);

  const { affected, outputs } = decide(files, packages, false);
  const ci = Object.entries({
    [`typecheck of ${affected.length} packages with their dependents`]: outputs.typecheck,
    "knip, i18n catalogs, and format and lint of every file": true,
    "full test suites": outputs.test || outputs.test_web || outputs.test_server,
    "desktop build": outputs.build,
    "desktop launch smoke": outputs.desktop_launch,
    rust: outputs.rust,
    "mobile native lint": outputs.mobile_native,
  }).flatMap(([job, runs]) => (runs ? [job] : []));

  const modeLabel = input.ci ? " --ci" : input.gate ? " --gate" : "";
  const summary = [`snow-fast-check${modeLabel} summary (${wall}s wall, budget ${budgetSeconds}s)`];
  for (const result of results) summary.push(`  ${result.outcome}  ${result.name}  ${result.time}`);
  if (capped.deferred.length > 0) {
    summary.push(`  DEFERRED → CI  ${capped.deferred.length} more nearby test files`);
  }
  const hasDeferred = results.some((result) => result.outcome === "DEFERRED");
  if (hasDeferred) {
    summary.push(
      strict
        ? "  FAILED: deferred steps are not permitted in --gate/--ci mode."
        : "  DEFERRED steps did not finish: they are unchecked, not passed. Snow CI runs them.",
    );
  }
  if (!input.ci) {
    summary.push(`  Snow CI covers: ${ci.join("; ")}`);
  }
  yield* Console.log(`\n${summary.join("\n")}`);
  return results.every((result) => result.outcome !== "FAIL") && (!strict || !hasDeferred);
});

export const snowFastCheckCommand = Command.make(
  "snow-fast-check",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    merge: Flag.Boolean("merge").pipe(
      Flag.withDescription(
        "Check only what the merge at HEAD, or in progress, changed beyond both parents.",
      ),
      Flag.withDefault(false),
    ),
    gate: Flag.Boolean("gate").pipe(
      Flag.withDescription(
        "Strict local landing gate: fail on any deferred step and check i18n when UI/translations changed.",
      ),
      Flag.withDefault(false),
    ),
    ci: Flag.Boolean("ci").pipe(
      Flag.withDescription(
        "Cloud fast-path mode: typecheck all affected packages, run all nearby tests without the 15-file cap, and fail on timeout.",
      ),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    fastCheck(input).pipe(
      Effect.catch((message) => Console.error(message).pipe(Effect.as(false))),
      // exitCode, not a failed exit, so piped output is not cut off (see check-changed.ts).
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(Command.withDescription("Run Snow Code's fast local check; Snow CI runs the rest."));

if (import.meta.main) {
  Command.run(snowFastCheckCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
