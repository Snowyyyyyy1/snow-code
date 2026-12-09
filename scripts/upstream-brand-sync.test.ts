import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { git } from "./check-changed.ts";

import {
  gitBrandFiles,
  isBrandCandidate,
  runBrandSync,
  syncBrandText,
} from "./upstream-brand-sync.ts";

describe("upstream brand sync", () => {
  it("replaces copy, JSX, templates and translation values without changing keys", () => {
    const source =
      'const title = "T3 Code"; const help = `Open T3 Code ${name}`; const view = <p>T3 Code</p>;';
    expect(syncBrandText("apps/web/src/View.tsx", source).text).toBe(
      source.replaceAll("T3 Code", "Snow Code"),
    );
    expect(
      syncBrandText("apps/web/src/i18n/translations/en.json", '{"T3 Code":"T3 Code"}').text,
    ).toBe('{"T3 Code":"Snow Code"}');
    expect(syncBrandText("README.md", "T3 Code uses snw and t3.cmd.").text).toBe(
      "Snow Code uses snw and snw.cmd.",
    );
  });

  it("leaves identifiers, imports, env, schema, executable names and paths alone", () => {
    const source = [
      'import app from "./T3 Code";',
      'export { app } from "@t3tools/T3 Code";',
      'const binaryPath = "t3.cmd";',
      'const tool = "t3_protocol";',
      'const schema = Schema.Literal("T3 Code");',
      'const file = path.join("T3 Code", "t3.cmd");',
      'const x = obj["T3 Code"];',
      'const env = "T3CODE_HOME";',
      'const packageName = "@t3tools/shared";',
      'const root = ".t3/userdata";',
      'const command = "t3";',
      'const protocol = "T3 Code";',
      'const config = { protocol: { label: "T3 Code" }, "tool": "T3 Code" };',
      'type Protocol = "T3 Code";',
      "// T3 Code comment",
    ].join("\n");
    expect(syncBrandText("apps/server/src/protocol.ts", source)).toEqual({
      text: source,
      hits: [],
    });
    expect(
      syncBrandText("README.md", "`@t3tools/shared` `T3CODE_HOME` `.t3` `t3_tool` `t3`").hits,
    ).toEqual([]);
  });

  it("reports unmapped public brands for review, and accepts approved mappings", () => {
    const original = "T3 Code at https://t3.app and https://app.t3.codes; T3";
    const result = syncBrandText("docs/user/start.md", original);
    expect(result.hits.map(({ from, to }) => [from, to])).toEqual([
      ["T3 Code", "Snow Code"],
      ["t3.app", undefined],
      ["app.t3.codes", undefined],
      ["T3", undefined],
    ]);
    expect(
      syncBrandText("README.md", "https://t3.app", { "t3.app": "approved.example" }).text,
    ).toBe("https://approved.example");
    expect(result.hits[0]).toMatchObject({ line: 1, column: 1 });
    expect(
      syncBrandText(
        "README.md",
        "https://t3.app.evil https://other.t3.app https://not-t3.app prefix-t3.cmd",
      ).hits,
    ).toEqual([]);
    expect(syncBrandText("README.md", "[Open](https://t3.app)").hits).toHaveLength(1);
  });

  it("excludes vendored, private, binary, manifest and unrelated files", () => {
    for (const file of [
      ".repos/a/README.md",
      "node_modules/a/README.md",
      "vendor/README.md",
      "private/README.md",
      "apps/web/private/View.tsx",
      "assets/icon.png",
      "package.json",
      "pnpm-lock.yaml",
      "../README.md",
      "scripts/upstream-brand-sync.ts",
      "scripts/upstream-brand-sync.test.ts",
      "docs/operations/upstream-sync.md",
    ]) {
      expect(isBrandCandidate(file), file).toBe(false);
      expect(syncBrandText(file, "T3 Code").hits, file).toEqual([]);
    }
  });

  it.effect(
    "uses the merge first parent, includes staged/local edits, and checks without writing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "brand-sync-" });
        const run = (...args: Array<string>) =>
          git(root, [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            ...args,
          ]).pipe(Effect.map((output) => output.toString().trim()));
        const put = (file: string, text: string) => fs.writeFileString(path.join(root, file), text);
        const commit = Effect.fnUntraced(function* (message: string) {
          yield* run("add", ".");
          yield* run("commit", "-qm", message);
        });
        yield* run("init", "-q", "-b", "main");
        yield* fs.makeDirectory(path.join(root, "docs"));
        yield* put("README.md", "T3 Code unchanged");
        yield* put("docs/changed.md", "T3 Code inherited\nBefore");
        yield* put("docs/deleted.md", "T3 Code");
        yield* put("docs/reordered.md", "T3 Code inherited\none\ntwo\nthree");
        yield* commit("base");
        const base = yield* run("rev-parse", "HEAD");
        expect(yield* Effect.flip(gitBrandFiles(root))).toContain("pass --base");
        yield* run("checkout", "-qb", "upstream");
        yield* put("docs/changed.md", "T3 Code inherited\nT3 Code and t3.cmd");
        yield* put("docs/new file.md", "T3 Code added");
        yield* put("docs/reordered.md", "one\ntwo\nthree\nT3 Code inherited\nSnow Code added");
        yield* fs.symlink("../README.md", path.join(root, "docs/link.md"));
        yield* run("rm", "docs/deleted.md");
        yield* commit("upstream");
        yield* run("checkout", "-q", "main");
        yield* put("docs/fork.md", "Snow Code");
        yield* commit("fork");
        yield* run("merge", "--no-ff", "-qm", "merge upstream", "upstream");
        yield* put("docs/fork.md", "T3 Code staged");
        yield* run("add", "docs/fork.md");
        yield* put("docs/untracked.md", "T3 Code untracked");
        const expected = [
          "docs/changed.md",
          "docs/fork.md",
          "docs/link.md",
          "docs/new file.md",
          "docs/reordered.md",
        ];
        expect(yield* gitBrandFiles(root)).toEqual(expected);
        expect(yield* gitBrandFiles(root, base)).toEqual(expected);
        const reports: Array<string> = [];
        expect(yield* runBrandSync(root, {}, (line) => reports.push(line))).toBe(0);
        expect(reports.join("\n")).toContain("docs/changed.md:2:1");
        expect(reports.join("\n")).not.toContain("docs/changed.md:1:1");
        expect(reports.join("\n")).not.toContain("docs/reordered.md:");
        expect(yield* runBrandSync(root, { check: true }, () => {})).toBe(1);
        expect(yield* fs.readFileString(path.join(root, "docs/changed.md"))).toBe(
          "T3 Code inherited\nT3 Code and t3.cmd",
        );
        expect(yield* runBrandSync(root, { write: true }, () => {})).toBe(0);
        expect(yield* runBrandSync(root, { check: true }, () => {})).toBe(0);
        expect(yield* fs.readFileString(path.join(root, "README.md"))).toBe("T3 Code unchanged");
        expect(yield* fs.readFileString(path.join(root, "docs/changed.md"))).toBe(
          "T3 Code inherited\nSnow Code and snw.cmd",
        );
        yield* put("docs/reordered.md", "one\ntwo\nthree\nT3 Code inherited\nT3 Code inherited");
        expect(yield* runBrandSync(root, { check: true }, () => {})).toBe(1);
        expect(yield* runBrandSync(root, { write: true }, () => {})).toBe(0);
        expect(yield* fs.readFileString(path.join(root, "docs/reordered.md"))).toBe(
          "one\ntwo\nthree\nT3 Code inherited\nSnow Code inherited",
        );
        yield* put("docs/changed.md", "Visit t3.app");
        expect(yield* runBrandSync(root, { write: true }, () => {})).toBe(0);
        expect(yield* runBrandSync(root, { check: true }, () => {})).toBe(1);
        expect(yield* Effect.flip(runBrandSync(root, { write: true, check: true }))).toContain(
          "mutually exclusive",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
