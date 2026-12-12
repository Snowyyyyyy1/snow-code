// oxlint-disable effecttsgo/node-builtin-import -- builds a throwaway fixture project in the OS temp directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { build } from "vite-plus";
import { expect, it } from "vite-plus/test";

import { renderBuiltUrl } from "./renderBuiltUrl.ts";

it("builds the EPUB reader page with relative URLs and the app index with absolute ones", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-render-built-url-"));
  try {
    const page = (name: string) =>
      `<!doctype html><html><body><script type="module" src="/${name}.ts"></script></body></html>`;
    await NodeFSP.writeFile(NodePath.join(root, "index.html"), page("index"));
    await NodeFSP.writeFile(NodePath.join(root, "epub-preview.html"), page("epub"));
    await NodeFSP.writeFile(NodePath.join(root, "index.ts"), "console.log('index');");
    await NodeFSP.writeFile(NodePath.join(root, "epub.ts"), "console.log('epub');");

    const output = await build({
      root,
      configFile: false,
      logLevel: "silent",
      experimental: { renderBuiltUrl },
      build: {
        write: false,
        rolldownOptions: { input: ["index.html", "epub-preview.html"] },
      },
    });
    const bundles = Array.isArray(output) ? output : [output];
    const html = (name: string) => {
      const asset = bundles
        .flatMap((bundle) => ("output" in bundle ? bundle.output : []))
        .find((item) => item.fileName === name);
      return asset?.type === "asset" ? String(asset.source) : "";
    };

    expect(html("epub-preview.html")).toMatch(/src="\.\/assets\/epub-[^"]+\.js"/);
    expect(html("epub-preview.html")).not.toMatch(/src="\/assets\//);
    expect(html("index.html")).toMatch(/src="\/assets\/index-[^"]+\.js"/);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
