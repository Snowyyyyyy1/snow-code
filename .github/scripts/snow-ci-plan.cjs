// Fine-grained Snow CI job planner layered on top of upstream ci-changes.cjs.
// Feature/fix branches run a single merged fast_check job for scoped changes;
// main, sync/**, workflow_dispatch, and core/infra edits fail open to the full suite.
const fs = require("node:fs");

const { decide, readWorkspace } = require("./ci-changes.cjs");

const FULL_SUITE_TRIGGER = [
  /^\.github\/workflows\/snow-ci\.yml$/,
  /^\.github\/scripts\/(ci-changes|snow-ci-plan)\.cjs$/,
  /^\.github\/actions\/setup-ci-deps\//,
  /^pnpm-(lock\.yaml|workspace\.yaml)$/,
  /^package\.json$/,
  /^knip\.jsonc$/,
  /^vite\.config\.ts$/,
  /^tsconfig(\.[^/]+)?\.json$/,
];

const I18N_PATH =
  /^(apps\/(web|mobile|mobile-nitro|marketing)\/|packages\/(client-runtime|contracts)\/)|gt\.config\.json$|\/i18n\//;

const KNIP_PATH =
  /(^|\/)(package\.json|tsconfig(\.[^/]+)?\.json|vite\.config\.[cm]?[jt]s|knip\.jsonc)$|^pnpm-(lock\.yaml|workspace\.yaml)$/;

const BUILD_EXE_PATH =
  /^apps\/server\/(scripts\/|src\/(bin|binMain|cli\/)|vite\.config\.ts)|^scripts\/lib\/cli-/;

const GRAPHQL_GITHUB_PATH = /^packages\/source-control-github\//;
const GRAPHQL_SERVER_PATH = /^apps\/server\//;
const GRAPHQL_LINEAR_PATH = /^packages\/issue-tracker-linear\//;
const ELECTRON_PATH = /^apps\/desktop\//;

function planSnowCi(files, packages, full) {
  const base = decide(files, packages, full);
  const everything = full || files === null || base.affected.length === packages.length;
  const list = files ?? [];

  const forcesFull =
    everything ||
    base.outputs.desktop_launch ||
    list.some((file) => FULL_SUITE_TRIGGER.some((pattern) => pattern.test(file)));

  // Fast path runs one merged Linux job when a branch diff is scoped to non-infra code.
  const fastPath = !forcesFull;

  const hasAny = (pattern) => everything || list.some((file) => pattern.test(file));
  const affectedNames = base.affected;
  const typecheckPackages = everything ? "" : affectedNames.join(" ");
  const testMobile = everything || affectedNames.includes("@t3tools/mobile");
  const otherTestPackages = base.outputs.test_packages
    .split(" ")
    .filter((name) => Boolean(name) && name !== "@t3tools/mobile");

  return {
    affected: base.affected,
    outputs: {
      ...base.outputs,
      test: everything ? base.outputs.test : otherTestPackages.length > 0,
      test_packages: everything ? "" : otherTestPackages.join(" "),
      test_mobile: testMobile,
      fast_path: fastPath,
      i18n: hasAny(I18N_PATH),
      knip: hasAny(KNIP_PATH),
      graphql_github: hasAny(GRAPHQL_GITHUB_PATH),
      graphql_server: hasAny(GRAPHQL_SERVER_PATH),
      graphql_linear: hasAny(GRAPHQL_LINEAR_PATH),
      need_electron: hasAny(ELECTRON_PATH),
      build_exe: hasAny(BUILD_EXE_PATH),
      typecheck_packages: typecheckPackages,
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const pathsIndex = args.indexOf("--paths");
  const files =
    pathsIndex === -1
      ? null
      : fs
          .readFileSync(args[pathsIndex + 1], "utf8")
          .split("\n")
          .filter(Boolean);
  const { affected, outputs } = planSnowCi(files, readWorkspace(), args.includes("--full"));

  console.error(`Affected packages: ${affected.join(", ") || "none"}`);
  console.error(`Snow CI mode: ${outputs.fast_path ? "fast-path" : "full"}`);
  for (const [key, value] of Object.entries(outputs)) console.log(`${key}=${value}`);
}

module.exports = { planSnowCi, readWorkspace };

if (require.main === module) main();
