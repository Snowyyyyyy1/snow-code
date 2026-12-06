import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: { "push-gateway": "src/main.ts" },
    format: "esm",
    platform: "node",
    target: "node22",
    outDir: "dist",
    dts: false,
    sourcemap: false,
    clean: true,
    outExtensions: () => ({ js: ".mjs" }),
    outputOptions: { codeSplitting: false },
    banner: { js: "#!/usr/bin/env node" },
    // Contract modules only define schemas; without this the barrel import keeps every one of them.
    treeshake: { moduleSideEffects: (id) => !/[\\/]packages[\\/]contracts[\\/]src[\\/]/.test(id) },
    // One file to copy to the VPS: everything but Node's own modules is bundled.
    deps: { alwaysBundle: (id) => !id.startsWith("node:"), onlyBundle: false },
  },
});
