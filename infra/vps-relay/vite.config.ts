import { defineConfig } from "vite-plus";

// ws loads these native accelerators only when installed and falls back to plain JS without them.
const OPTIONAL_NATIVE = new Set(["bufferutil", "utf-8-validate"]);

export default defineConfig({
  pack: {
    entry: { "vps-relay": "src/main.ts" },
    format: "esm",
    platform: "node",
    target: "node20",
    outDir: "dist",
    dts: false,
    sourcemap: false,
    clean: true,
    outExtensions: () => ({ js: ".mjs" }),
    outputOptions: { codeSplitting: false },
    banner: { js: "#!/usr/bin/env node" },
    // Contract modules only define schemas; without this the barrel import keeps every one of them.
    treeshake: { moduleSideEffects: (id) => !/[\\/]packages[\\/]contracts[\\/]src[\\/]/.test(id) },
    deps: {
      alwaysBundle: (id) => !id.startsWith("node:") && !OPTIONAL_NATIVE.has(id),
      neverBundle: (id) => OPTIONAL_NATIVE.has(id),
      onlyBundle: false,
    },
  },
});
