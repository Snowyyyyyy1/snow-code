// oxlint-disable effecttsgo/node-builtin-import -- drives the script against a scratch git repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  capTests,
  MAX_TESTS,
  mergeChangedFiles,
  owningPackages,
  runWithinBudget,
} from "./snow-fast-check.ts";

const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: NodePath.join(NodeOS.tmpdir(), "snow-fast-check-empty-gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

// main and upstream both edit shared.txt; upstream also adds theirs.txt and main adds ours.txt.
function mergeFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snow-fast-check-")),
  );
  const write = (file: string, content: string) =>
    NodeFS.writeFileSync(NodePath.join(root, file), content);
  const git = (...args: Array<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: root, encoding: "utf8", env });
    return { status: result.status, stdout: result.stdout.trim() };
  };
  git("init", "-q", "-b", "main");
  write("shared.txt", "base\n");
  write("untouched.txt", "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("switch", "-qc", "upstream");
  write("shared.txt", "upstream\n");
  write("theirs.txt", "upstream\n");
  git("add", ".");
  git("commit", "-qm", "upstream");
  git("switch", "-q", "main");
  write("shared.txt", "fork\n");
  write("ours.txt", "fork\n");
  git("add", ".");
  git("commit", "-qm", "fork");
  return {
    root,
    git,
    write,
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it.layer(NodeServices.layer)("snow-fast-check --merge", (it) => {
  it.effect("lists unmerged files while the merge is in progress", () =>
    Effect.gen(function* () {
      using repo = mergeFixture();
      assert.notStrictEqual(repo.git("merge", "-q", "upstream").status, 0);
      assert.deepStrictEqual(yield* mergeChangedFiles(repo.root), ["shared.txt"]);
    }),
  );

  it.effect(
    "lists a resolution but not either side's own changes, before and after the commit",
    () =>
      Effect.gen(function* () {
        using repo = mergeFixture();
        repo.git("merge", "-q", "upstream");
        repo.write("shared.txt", "resolved\n");
        repo.git("add", "shared.txt");
        assert.deepStrictEqual(yield* mergeChangedFiles(repo.root), ["shared.txt"]);
        repo.git("commit", "-qm", "merge");
        assert.deepStrictEqual(yield* mergeChangedFiles(repo.root), ["shared.txt"]);
      }),
  );

  it.effect("fails without a merge", () =>
    Effect.gen(function* () {
      using repo = mergeFixture();
      const error = yield* Effect.flip(mergeChangedFiles(repo.root));
      assert.include(error, "--merge needs a merge");
    }),
  );
});

describe("snow-fast-check selection", () => {
  it("typechecks only the deepest owning package", () => {
    const packages = [
      { name: "a", dir: "apps/a" },
      { name: "nested", dir: "apps/a/nested" },
      { name: "b", dir: "packages/b" },
    ];
    assert.deepStrictEqual(
      owningPackages(["apps/a/nested/x.ts", "packages/b/y.ts", "README.md"], packages),
      ["b", "nested"],
    );
  });

  it("keeps changed tests first and defers the rest past the cap", () => {
    const beside = Array.from({ length: MAX_TESTS + 2 }, (_, i) => `src/f${i}.test.ts`);
    const changed = "src/z-changed.test.ts";
    const { run: selected, deferred } = capTests([...beside, changed], new Set([changed]));
    assert.strictEqual(selected[0], changed);
    assert.strictEqual(selected.length, MAX_TESTS);
    assert.strictEqual(deferred.length, 3);
  });
});

describe("runWithinBudget", () => {
  it.effect("defers steps still running or not started at the wall budget", () =>
    Effect.gen(function* () {
      const step = (name: string, seconds: number, ok = true) => ({
        name,
        run: Effect.sleep(`${seconds} seconds`).pipe(Effect.as({ ok, output: "" })),
      });
      const fiber = yield* runWithinBudget(
        [step("fast", 10), step("fails", 20, false), step("slow", 200), step("late", 5)],
        { concurrency: 3, budgetSeconds: 120 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("121 seconds");
      const results = yield* Fiber.join(fiber);
      assert.deepStrictEqual(
        results.map((result) => [result.name, result.outcome]),
        [
          ["fast", "pass"],
          ["fails", "FAIL"],
          ["slow", "DEFERRED"],
          ["late", "pass"],
        ],
      );
    }),
  );

  it.effect("defers a step that would start after the budget", () =>
    Effect.gen(function* () {
      const fiber = yield* runWithinBudget(
        [
          {
            name: "long",
            run: Effect.sleep("130 seconds").pipe(Effect.as({ ok: true, output: "" })),
          },
          { name: "queued", run: Effect.succeed({ ok: true, output: "" }) },
        ],
        { concurrency: 1, budgetSeconds: 120 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("121 seconds");
      const results = yield* Fiber.join(fiber);
      assert.deepStrictEqual(
        results.map((result) => result.outcome),
        ["DEFERRED", "DEFERRED"],
      );
    }),
  );
});
