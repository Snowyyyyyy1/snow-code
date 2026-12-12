// oxlint-disable effecttsgo/node-builtin-import -- drives the script against scratch git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  analyzeUpstreamRadar,
  categorizeCommitSubject,
  classifyRolloutSignals,
  formatRadarReport,
  parseMergeTreeConflicts,
} from "./snow-upstream-radar.ts";

const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: NodePath.join(NodeOS.tmpdir(), "snow-upstream-radar-empty-gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function radarRepoFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snow-upstream-radar-")),
  );
  const write = (file: string, content: string) => {
    const fullPath = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
    NodeFS.writeFileSync(fullPath, content);
  };
  const git = (...args: Array<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd: root, encoding: "utf8", env });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    }
    return result.stdout.trim();
  };

  git("init", "-q", "-b", "main");
  write("shared.txt", "base\n");
  write("apps/mobile/src/App.tsx", "export const App = () => null;\n");
  git("add", ".");
  git("commit", "-qm", "chore: initial");

  git("switch", "-qc", "upstream-main");
  write("shared.txt", "upstream-version\n");
  write("apps/server/src/persistence/Migrations/140_NewTable.ts", "export const migration = {};\n");
  git("add", ".");
  git("commit", "-qm", "feat(server): add migration 140");

  write("apps/mobile/modules/t3-native-controls/ios/Control.swift", "// updated\n");
  git("add", ".");
  git("commit", "-qm", "perf(mobile): speed up native control");

  write("apps/mobile/src/App.tsx", "export const App = () => 'fixed';\n");
  git("add", ".");
  git("commit", "-qm", "fix(mobile): update app text");

  git("switch", "-q", "main");
  write("shared.txt", "snow-version\n");
  // Fork-only native file must NOT trigger upstream native rebuild signal.
  write("native/iroh-direct/src/lib.rs", "// snow only\n");
  git("add", ".");
  git("commit", "-qm", "feat(snow): fork-only change");

  return {
    root,
    git,
    write,
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("snow-upstream-radar pure helpers", () => {
  it("categorizes conventional commit subjects", () => {
    assert.strictEqual(categorizeCommitSubject("feat(web): add welcome installer"), "feat");
    assert.strictEqual(categorizeCommitSubject("feat!: breaking change"), "feat");
    assert.strictEqual(categorizeCommitSubject("perf(ws): batch ack frames"), "perf");
    assert.strictEqual(categorizeCommitSubject("fix: handle empty state"), "fix");
    assert.strictEqual(categorizeCommitSubject("chore: bump deps"), "other");
  });

  it("classifies SQLite migrations and iOS vs Android native fingerprint inputs", () => {
    const signals = classifyRolloutSignals([
      "apps/server/src/persistence/Migrations/134_Example.ts",
      "apps/server/src/persistence/Migrations/134_Example.test.ts",
      "apps/mobile/modules/t3-native-controls/ios/Foo.swift",
      "apps/mobile/modules/t3-host-key/tests/ios/main.swift",
      "apps/mobile/src/features/threads/ThreadFeed.tsx",
    ]);

    assert.strictEqual(signals.migrations.required, true);
    assert.deepStrictEqual(signals.migrations.files, [
      "apps/server/src/persistence/Migrations/134_Example.ts",
    ]);
    assert.strictEqual(signals.mobileNative.requiresNativeRebuild, true);
    assert.strictEqual(signals.mobileNative.iosVerdict, "native-rebuild");
    assert.strictEqual(signals.mobileNative.androidVerdict, "ota");
    assert.deepStrictEqual(signals.mobileNative.iosFiles, [
      "apps/mobile/modules/t3-native-controls/ios/Foo.swift",
    ]);
    assert.deepStrictEqual(signals.mobileNative.androidFiles, []);
  });

  it("reports OTA OK when only JS mobile files change", () => {
    const signals = classifyRolloutSignals([
      "apps/mobile/src/features/connection/pairing.ts",
      "packages/client-runtime/src/connection/supervisor.ts",
    ]);
    assert.strictEqual(signals.migrations.required, false);
    assert.strictEqual(signals.mobileNative.requiresNativeRebuild, false);
    assert.strictEqual(signals.mobileNative.iosVerdict, "ota");
    assert.strictEqual(signals.mobileNative.androidVerdict, "ota");
  });

  it("parses git merge-tree conflict paths", () => {
    assert.deepStrictEqual(parseMergeTreeConflicts("deadbeef\n", 0), []);
    assert.deepStrictEqual(
      parseMergeTreeConflicts("deadbeef\nb.txt\na.txt\n\nAuto-merging b.txt\n", 1),
      ["a.txt", "b.txt"],
    );
  });
});

it.layer(NodeServices.layer)("snow-upstream-radar git integration", (it) => {
  it.effect(
    "detects commits, merge-tree conflicts, migrations, and iOS native changes without touching the tree",
    () =>
      Effect.gen(function* () {
        using repo = radarRepoFixture();
        const report = yield* analyzeUpstreamRadar({
          root: repo.root,
          base: "main",
          target: "upstream-main",
          fetch: false,
        });

        assert.strictEqual(report.commitCount, 3);
        assert.deepStrictEqual(report.counts, { feat: 1, perf: 1, fix: 1, other: 0 });
        assert.deepStrictEqual(report.conflicts, ["shared.txt"]);
        assert.strictEqual(report.migrations.required, true);
        assert.deepStrictEqual(report.migrations.files, [
          "apps/server/src/persistence/Migrations/140_NewTable.ts",
        ]);
        // Fork-only native/iroh-direct change on main must not appear; only upstream iOS Swift change appears.
        assert.strictEqual(report.mobileNative.iosVerdict, "native-rebuild");
        assert.strictEqual(report.mobileNative.androidVerdict, "ota");
        assert.deepStrictEqual(report.mobileNative.iosFiles, [
          "apps/mobile/modules/t3-native-controls/ios/Control.swift",
        ]);
        assert.strictEqual(repo.git("status", "--porcelain"), "");

        const formatted = formatRadarReport(report);
        assert.include(formatted, "1 conflicting file(s)");
        assert.include(formatted, "upgrade MacBook + Mac mini servers together");
        assert.include(formatted, "NATIVE IPA REBUILD REQUIRED");
      }),
  );
});
