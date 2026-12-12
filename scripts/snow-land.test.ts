// oxlint-disable effecttsgo/node-builtin-import -- drives the script against scratch git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { verifyLandable } from "./snow-land.ts";

const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: NodePath.join(NodeOS.tmpdir(), "snow-land-empty-gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function createRepoFixture() {
  const base = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snow-land-")),
  );
  const bare = NodePath.join(base, "origin.git");
  const work = NodePath.join(base, "work");
  const git = (cwd: string, ...args: Array<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8", env });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    }
    return result.stdout.trim();
  };
  NodeFS.mkdirSync(bare);
  git(bare, "init", "--bare", "-q", "-b", "main");
  NodeFS.mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  git(work, "remote", "add", "origin", bare);
  NodeFS.writeFileSync(NodePath.join(work, "a.txt"), "base\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", "-u", "origin", "main");
  return {
    work,
    bare,
    git: (...args: Array<string>) => git(work, ...args),
    [Symbol.dispose]() {
      NodeFS.rmSync(base, { recursive: true, force: true });
    },
  };
}

it.layer(NodeServices.layer)("snow-land verifyLandable", (it) => {
  it.effect("accepts a clean fast-forward commit ahead of origin/main", () =>
    Effect.gen(function* () {
      using repo = createRepoFixture();
      NodeFS.writeFileSync(NodePath.join(repo.work, "a.txt"), "next\n");
      repo.git("add", "a.txt");
      repo.git("commit", "-qm", "next");

      const check = yield* verifyLandable(repo.work, "origin", "main");
      assert.strictEqual(check.aheadCount, 1);
      assert.strictEqual(check.isMergeCommit, false);
    }),
  );

  it.effect("rejects dirty working trees and diverged branches", () =>
    Effect.gen(function* () {
      using repo = createRepoFixture();
      NodeFS.writeFileSync(NodePath.join(repo.work, "dirty.txt"), "x\n");
      const dirtyErr = yield* Effect.flip(verifyLandable(repo.work, "origin", "main"));
      assert.include(dirtyErr, "not clean");

      NodeFS.rmSync(NodePath.join(repo.work, "dirty.txt"));
      const sameErr = yield* Effect.flip(verifyLandable(repo.work, "origin", "main"));
      assert.include(sameErr, "already at origin/main");
    }),
  );
});
