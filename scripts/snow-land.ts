// Tier B fast landing: runs the strict local fast gate (~2-5s on Apple silicon),
// verifies fast-forward ancestry against origin/main, and pushes HEAD straight to main
// while Snow CI runs the full balanced suite asynchronously as the deep safety net.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { git, gitLines } from "./check-changed.ts";

export interface LandPrecheck {
  readonly headSha: string;
  readonly mainSha: string;
  readonly isMergeCommit: boolean;
  readonly aheadCount: number;
}

export const verifyLandable = Effect.fn("snowLand.verifyLandable")(function* (
  root: string,
  remote: string,
  branch: string,
) {
  const dirty = yield* gitLines(root, ["status", "--porcelain"]);
  if (dirty.length > 0) {
    return yield* Effect.fail(
      `snow-land: working tree is not clean (${dirty.length} modified/untracked paths). Commit or stash first.`,
    );
  }

  yield* git(root, ["fetch", "-q", remote, branch]).pipe(
    Effect.mapError((error) => `snow-land: failed to fetch ${remote}/${branch}: ${error}`),
  );

  const targetRef = `${remote}/${branch}`;
  const headSha = (yield* git(root, ["rev-parse", "HEAD"])).toString().trim();
  const mainSha = (yield* git(root, ["rev-parse", targetRef])).toString().trim();

  if (headSha === mainSha) {
    return yield* Effect.fail(
      `snow-land: HEAD (${headSha.slice(0, 10)}) is already at ${targetRef}. Nothing to land.`,
    );
  }

  const isAncestor = yield* git(root, ["merge-base", "--is-ancestor", targetRef, "HEAD"]).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!isAncestor) {
    return yield* Effect.fail(
      `snow-land: ${targetRef} (${mainSha.slice(0, 10)}) is not an ancestor of HEAD (${headSha.slice(0, 10)}). Merge ${targetRef} first; force-push is never used.`,
    );
  }

  const parents =
    (yield* gitLines(root, ["rev-list", "--parents", "-n", "1", "HEAD"]))[0]?.split(" ") ?? [];
  const aheadRaw = (yield* git(root, ["rev-list", "--count", `${targetRef}..HEAD`]))
    .toString()
    .trim();
  return {
    headSha,
    mainSha,
    isMergeCommit: parents.length >= 3,
    aheadCount: Number(aheadRaw) || 0,
  } satisfies LandPrecheck;
});

const runLand = Effect.fn("snowLand")(function* (input: {
  readonly remote: string;
  readonly branch: string;
  readonly dryRun: boolean;
  readonly skipGate: boolean;
}) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const started = yield* Clock.currentTimeMillis;

  const check = yield* verifyLandable(root, input.remote, input.branch);
  const targetRef = `${input.remote}/${input.branch}`;
  yield* Console.log(
    `snow-land: ${check.headSha.slice(0, 10)} is ${check.aheadCount} commit(s) ahead of ${targetRef} (${check.mainSha.slice(0, 10)}), fast-forward verified.`,
  );

  if (!input.skipGate) {
    const gateArgs = [
      "scripts/snow-fast-check.ts",
      "--gate",
      ...(check.isMergeCommit ? ["--merge"] : [targetRef]),
    ];
    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(process.execPath, gateArgs, {
            cwd: root,
            stdout: "inherit",
            stderr: "inherit",
          }),
        );
        return yield* handle.exitCode;
      }),
    );
    if (exitCode !== 0) {
      return yield* Effect.fail(
        `snow-land: local fast gate failed (exit ${exitCode}). Fix failures before landing.`,
      );
    }
  }

  const wall = (((yield* Clock.currentTimeMillis) - started) / 1000).toFixed(1);
  if (input.dryRun) {
    yield* Console.log(
      `\nsnow-land [dry-run]: would fast-forward ${input.remote}/${input.branch} to ${check.headSha.slice(0, 10)} (${wall}s).`,
    );
    return;
  }

  yield* git(root, ["push", input.remote, `${check.headSha}:refs/heads/${input.branch}`]).pipe(
    Effect.mapError((error) => `snow-land: fast-forward push failed: ${error}`),
  );

  const totalWall = (((yield* Clock.currentTimeMillis) - started) / 1000).toFixed(1);
  yield* Console.log(
    `\nsnow-land: landed ${check.headSha.slice(0, 10)} on ${input.remote}/${input.branch} in ${totalWall}s.\nFull Snow CI is running asynchronously on GitHub Actions as the deep safety net.`,
  );
});

export const snowLandCommand = Command.make(
  "snow-land",
  {
    remote: Flag.String("remote").pipe(
      Flag.withDescription("Git remote to land onto."),
      Flag.withDefault("origin"),
    ),
    branch: Flag.String("branch").pipe(
      Flag.withDescription("Target branch to fast-forward."),
      Flag.withDefault("main"),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Run ancestry check and local fast gate without pushing."),
      Flag.withDefault(false),
    ),
    skipGate: Flag.Boolean("skip-gate").pipe(
      Flag.withDescription("Skip snow-fast-check --gate (only when you already ran it)."),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    runLand(input).pipe(
      Effect.catch((message) =>
        Console.error(String(message)).pipe(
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
    "Fast-forward HEAD to main after the ~3s local fast gate passes (cloud full CI runs async).",
  ),
);

if (import.meta.main) {
  Command.run(snowLandCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
