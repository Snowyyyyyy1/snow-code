#!/usr/bin/env node
import * as NodeUtil from "node:util";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ts from "typescript-legacy";

import { git } from "./check-changed.ts";

export const BRAND_REPLACEMENTS: Readonly<Record<string, string>> = {
  "T3 Code": "Snow Code",
  "t3.cmd": "snw.cmd",
};

const EXCLUDED = /(?:^|\/)(?:\.repos|node_modules|vendor|private|\.git)(?:\/|$)/;
const SOURCE = /\.[cm]?[jt]sx?$/;
const POLICY_FILE =
  /^(?:scripts\/upstream-brand-sync(?:\.test)?\.ts|docs\/operations\/upstream-sync\.md)$/;
const INTERNAL_NAME =
  /(?:id|key|type|tag|protocol|scheme|package|command|binary|executable|path|file|env|tool|import|module|url|origin|host)$/i;
const PROTECTED =
  /@t3tools\/[\w/.-]+|\b[A-Z][A-Z0-9_]*T3[A-Z0-9_]*\b|\bT3CODE_[A-Z0-9_]+\b|\bt3_[\w]+\b|(?<![\w.])\.t3\b[\w/.-]*/g;
const BRAND = /\bT3 Code\b|\bt3\.cmd\b|\b(?:app\.t3\.codes|t3\.app|t3\.codes)\b|\bT3\b/g;
const decodeMapping = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

export function isBrandCandidate(file: string): boolean {
  return (
    !EXCLUDED.test(file) &&
    !POLICY_FILE.test(file) &&
    !file.startsWith("/") &&
    !file.split("/").includes("..") &&
    (/(?:^|\/)README(?:\.[\w-]+)?\.md$/i.test(file) ||
      (/^docs\//.test(file) && /\.mdx?$/.test(file)) ||
      (/^(?:apps|packages|scripts)\//.test(file) &&
        (SOURCE.test(file) ||
          /(?:\/i18n\/|\/translations\/).*\.json$/.test(file) ||
          /\.html$/.test(file))))
  );
}

type Span = { start: number; end: number };
export interface BrandHit {
  readonly line: number;
  readonly column: number;
  readonly from: string;
  readonly to: string | undefined;
}

function visibleSpans(file: string, text: string): Array<Span> {
  if (!SOURCE.test(file) && !file.endsWith(".json")) return [{ start: 0, end: text.length }];
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".json")
      ? ts.ScriptKind.JSON
      : file.endsWith("x")
        ? ts.ScriptKind.TSX
        : ts.ScriptKind.TS,
  );
  const spans: Array<Span> = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isPropertyAssignment(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isVariableDeclaration(node) ||
        ts.isJsxAttribute(node)) &&
      node.name &&
      INTERNAL_NAME.test(node.name.getText(source).replace(/^["']|["']$/g, ""))
    )
      return;
    if (
      ts.isImportDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      ts.isTypeNode(node)
    )
      return;
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      const parent = node.parent;
      if (
        (ts.isPropertyAssignment(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isVariableDeclaration(parent) ||
          ts.isJsxAttribute(parent)) &&
        (parent.name === node || (parent.name && INTERNAL_NAME.test(parent.name.getText(source))))
      )
        return;
      if (ts.isElementAccessExpression(parent)) return;
      if (
        ts.isCallExpression(parent) &&
        /(?:Schema\.|\b(?:Literal|Literals|literal|join|resolve|require|import|execFile|spawn)\b)/.test(
          parent.expression.getText(source),
        )
      )
        return;
      if (
        ts.isStringLiteralLike(node) &&
        !/^https?:\/\//.test(node.text) &&
        /[/\\]/.test(node.text)
      )
        return;
      const start = node.getStart(source) + (ts.isJsxText(node) ? 0 : 1);
      spans.push({ start, end: node.end - (ts.isJsxText(node) ? 0 : 1) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return spans;
}

export function syncBrandText(
  file: string,
  text: string,
  replacements = BRAND_REPLACEMENTS,
  changedLines?: ReadonlySet<number>,
) {
  if (!isBrandCandidate(file) || text.includes("\0")) return { text, hits: [] as Array<BrandHit> };
  const protectedSpans = [...text.matchAll(PROTECTED)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  const hits: Array<BrandHit> = [];
  const edits: Array<Span & { value: string }> = [];
  for (const span of visibleSpans(file, text)) {
    for (const match of text.slice(span.start, span.end).matchAll(BRAND)) {
      const start = span.start + match.index;
      const end = start + match[0].length;
      if (protectedSpans.some((part) => start < part.end && end > part.start)) continue;
      const tokenStart = text.slice(0, start).search(/[^\s`"'<>]*$/);
      const tokenEnd = text.slice(end).search(/[\s`"'<>]|$/);
      const token = text.slice(tokenStart, end + tokenEnd);
      if (
        (/[\\/]/.test(token) && !/(?:^|[([])https?:\/\//.test(token)) ||
        /[\w.-]/.test(text[start - 1] ?? "") ||
        /^(?:[\w-]|\.[\w-])/.test(text.slice(end))
      )
        continue;
      const before = text.slice(0, start);
      const line = before.split("\n").length;
      if (changedLines !== undefined && !changedLines.has(line)) continue;
      const column = start - before.lastIndexOf("\n");
      const to = replacements[match[0]];
      hits.push({ line, column, from: match[0], to });
      if (to !== undefined) edits.push({ start, end, value: to });
    }
  }
  for (const edit of edits.toSorted((a, b) => b.start - a.start)) {
    text = text.slice(0, edit.start) + edit.value + text.slice(edit.end);
  }
  return { text, hits };
}

const gitBrandBase = Effect.fn("upstreamBrandSync.gitBrandBase")(function* (
  root: string,
  base?: string,
) {
  const merge = base
    ? undefined
    : (yield* git(root, ["rev-list", "--first-parent", "--merges", "-n", "1", "HEAD"]))
        .toString()
        .trim();
  if (!base && !merge)
    return yield* Effect.fail("No merge commit found; pass --base <pre-sync-commit>.");
  return (yield* git(root, ["rev-parse", "--verify", `${base ?? `${merge}^1`}^{commit}`]))
    .toString()
    .trim();
});

export const gitBrandFiles = Effect.fn("upstreamBrandSync.gitBrandFiles")(function* (
  root: string,
  base?: string,
) {
  const comparison = yield* gitBrandBase(root, base);
  const run = (...args: Array<string>) =>
    git(root, args).pipe(Effect.map((output) => output.toString().trimEnd()));
  const files = yield* run(
    "diff",
    "--name-only",
    "--no-renames",
    "--diff-filter=ACMRT",
    "-z",
    comparison,
    "--",
  );
  return [...new Set(files.split("\0").filter(isBrandCandidate))].sort();
});

export const runBrandSync = Effect.fn("upstreamBrandSync.runBrandSync")(function* (
  root: string,
  options: {
    base?: string;
    write?: boolean;
    check?: boolean;
    replacements?: Readonly<Record<string, string>>;
  },
  report: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
) {
  if (options.write && options.check)
    return yield* Effect.fail("--write and --check are mutually exclusive.");
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let count = 0;
  const comparison = yield* gitBrandBase(root, options.base);
  for (const file of yield* gitBrandFiles(root, comparison)) {
    const target = path.resolve(root, file);
    if ((yield* fs.lstat(target)).type !== "File") continue;
    const patch = (yield* git(root, [
      "diff",
      "--unified=0",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      comparison,
      "--",
      file,
    ])).toString();
    const changedLines = new Set<number>();
    const removedLines = new Map<string, number>();
    const addedLines: Array<{ line: number; text: string }> = [];
    let nextLine: number | undefined;
    for (const line of patch.split("\n")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) nextLine = Number(hunk[1]);
      else if (nextLine !== undefined && line.startsWith("+")) {
        addedLines.push({ line: nextLine++, text: line.slice(1) });
      } else if (nextLine !== undefined && line.startsWith("-")) {
        const text = line.slice(1);
        removedLines.set(text, (removedLines.get(text) ?? 0) + 1);
      } else if (nextLine !== undefined && line.startsWith(" ")) nextLine++;
    }
    for (const { line, text } of addedLines) {
      const removed = removedLines.get(text) ?? 0;
      if (removed > 0) removedLines.set(text, removed - 1);
      else changedLines.add(line);
    }
    const original = yield* fs.readFileString(target);
    const result = syncBrandText(file, original, options.replacements, changedLines);
    for (const hit of result.hits) {
      report(
        `${file}:${hit.line}:${hit.column}: ${hit.from} -> ${hit.to ?? "REVIEW (no approved mapping)"}`,
      );
      count += 1;
    }
    if (options.write && result.text !== original) yield* fs.writeFileString(target, result.text);
  }
  report(
    `${options.check ? "Check" : options.write ? "Write" : "Dry run"}: ${count} brand occurrence(s).`,
  );
  return options.check && count > 0 ? 1 : 0;
});

if (import.meta.main) {
  Effect.gen(function* () {
    const { values } = NodeUtil.parseArgs({
      options: {
        base: { type: "string" },
        write: { type: "boolean" },
        check: { type: "boolean" },
        mapping: { type: "string" },
      },
    });
    const replacements = { ...BRAND_REPLACEMENTS };
    if (values.mapping) {
      const fs = yield* FileSystem.FileSystem;
      const mapping = yield* decodeMapping(yield* fs.readFileString(values.mapping));
      for (const [from, to] of Object.entries(mapping)) {
        if (
          !["T3 Code", "t3.cmd", "t3.app", "app.t3.codes", "t3.codes"].includes(from) ||
          !to.trim()
        )
          return yield* Effect.fail(`Unsupported brand mapping: ${from}`);
        replacements[from] = to;
      }
    }
    const root = (yield* git(process.cwd(), ["rev-parse", "--show-toplevel"])).toString().trim();
    process.exitCode = yield* runBrandSync(root, { ...values, replacements });
  }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
