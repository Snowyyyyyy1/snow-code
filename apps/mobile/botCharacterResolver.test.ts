import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const { getDefaultConfig } = require("expo/metro-config");
const { resolve } = NodeModule.createRequire(require.resolve("expo/metro-config"))(
  "metro-resolver",
);
const { withBotCharacterRenderer } = require("./botCharacterResolver.js");

const appRoot = import.meta.dirname;
const stubEntry = NodePath.join(appRoot, "src/features/bots/characterStub.ts");
const workspaceRoots: string[] = [];

afterEach(() => {
  for (const root of workspaceRoots.splice(0))
    NodeFS.rmSync(root, { recursive: true, force: true });
});

function temporaryWorkspace(files: Record<string, string> = {}) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bot-character-"));
  workspaceRoots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, file), contents);
  }
  return root;
}

function lookup(path: string) {
  const stat = NodeFS.statSync(path, { throwIfNoEntry: false });
  return stat
    ? { exists: true as const, type: stat.isDirectory() ? "d" : "f", realPath: path }
    : { exists: false as const };
}

// Resolves the way Metro does: its own resolver, with this app's resolver options.
function resolveFrom(workspaceRoot: string, originModulePath: string, moduleName: string) {
  const { resolver } = withBotCharacterRenderer(getDefaultConfig(appRoot), workspaceRoot);
  const context = {
    allowHaste: false,
    assetExts: new Set(resolver.assetExts),
    customResolverOptions: {},
    disableHierarchicalLookup: false,
    doesFileExist: (path: string) => lookup(path).type === "f",
    extraNodeModules: null,
    dev: true,
    getPackage: () => null,
    getPackageForModule: () => null,
    fileSystemLookup: lookup,
    mainFields: ["react-native", "browser", "main"],
    originModulePath,
    nodeModulesPaths: [],
    preferNativePlatform: true,
    resolveAsset: () => null,
    redirectModulePath: (path: string) => path,
    resolveHasteModule: () => null,
    resolveHastePackage: () => null,
    resolveRequest: resolver.resolveRequest,
    sourceExts: resolver.sourceExts,
    unstable_conditionNames: [],
    unstable_conditionsByPlatform: {},
    unstable_enablePackageExports: true,
    unstable_incrementalResolution: false,
    unstable_logWarning: () => undefined,
  };
  return resolve(context, moduleName, "ios");
}

describe("withBotCharacterRenderer", () => {
  it("always resolves the slot to the repository engine", () => {
    const root = temporaryWorkspace({
      "private/character/mobile.ts": "export const characterRenderer = null;",
    });
    expect(resolveFrom(root, NodePath.join(appRoot, "index.ts"), "@t3tools/bot-character")).toEqual(
      { type: "sourceFile", filePath: NodePath.join(root, "packages/bot-character/src/mobile.ts") },
    );
  });

  it("resolves the slot and the engine's relative imports", () => {
    const root = temporaryWorkspace({
      "packages/bot-character/src/mobile.ts":
        'export * from "./engine.mjs";\nimport "./shapes.js";\n',
      "packages/bot-character/src/engine.mjs": "export const characterRenderer = null;\n",
      "packages/bot-character/src/shapes.js": "module.exports = {};\n",
    });
    const entry = NodePath.join(root, "packages/bot-character/src/mobile.ts");
    expect(resolveFrom(root, NodePath.join(appRoot, "index.ts"), "@t3tools/bot-character")).toEqual(
      { type: "sourceFile", filePath: entry },
    );
    expect(resolveFrom(root, entry, "./engine.mjs")).toEqual({
      type: "sourceFile",
      filePath: NodePath.join(root, "packages/bot-character/src/engine.mjs"),
    });
    expect(resolveFrom(root, entry, "./shapes.js")).toEqual({
      type: "sourceFile",
      filePath: NodePath.join(root, "packages/bot-character/src/shapes.js"),
    });
  });

  it("leaves every other module to Metro", () => {
    const root = temporaryWorkspace();
    expect(
      resolveFrom(root, NodePath.join(appRoot, "index.ts"), "./src/features/bots/characterStub"),
    ).toEqual({
      type: "sourceFile",
      filePath: stubEntry,
    });
  });
});
