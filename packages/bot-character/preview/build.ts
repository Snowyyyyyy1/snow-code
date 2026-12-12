// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A dev script run with plain node, outside any Effect runtime.
// Builds the preview into one self-contained HTML file.
// Usage: node preview/build.ts <out.html> [--old <path to private/character>]
// The old renderer is private: the output may embed it, so write it outside the repository.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { build } from "esbuild";

const here = import.meta.dirname;
const args = process.argv.slice(2);
const oldFlag = args.indexOf("--old");
const oldDir =
  oldFlag >= 0
    ? NodePath.resolve(args[oldFlag + 1]!)
    : NodePath.resolve(here, "../../../private/character");
const out = NodePath.resolve(
  args.find((arg, index) => !arg.startsWith("--") && (oldFlag < 0 || index !== oldFlag + 1)) ??
    NodePath.join(process.env.TMPDIR ?? "/tmp", "bot-character-preview.html"),
);
const oldEntry = NodePath.join(oldDir, "web.ts");
const withOld = NodeFS.existsSync(oldEntry);

const result = await build({
  entryPoints: [NodePath.join(here, "page.ts")],
  bundle: true,
  write: false,
  format: "iife",
  target: "es2022",
  minify: false,
  legalComments: "none",
  plugins: [
    {
      name: "old-character",
      setup(context) {
        context.onResolve({ filter: /^old-character$/ }, () => ({
          path: withOld ? oldEntry : NodePath.join(here, "noOldEngine.ts"),
        }));
      },
    },
  ],
});

const script = result.outputFiles[0]!.text.replace(/<\/script/g, "<\\/script");

const css = `
:root { color-scheme: light; --bg: #f5f6f8; --card: #fff; --ink: #1d2230; --muted: #69708a; --line: #e3e6ee; --accent: #3b82f6; }
body.dark { color-scheme: dark; --bg: #15171c; --card: #1e2128; --ink: #e8eaf0; --muted: #9aa1b4; --line: #2e323c; }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; background: var(--bg); color: var(--ink); font: 14px/1.5 -apple-system, "PingFang SC", system-ui, sans-serif; }
h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 15px; margin: 14px 0 8px; } h3 { font-size: 13px; margin: 12px 0 4px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 6px 18px 16px; margin: 14px 0; }
.hint { color: var(--muted); font-size: 12.5px; margin: 0 0 8px; }
.group { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 4px 0; }
.group-title { width: 170px; color: var(--muted); font-size: 12.5px; }
button, select { font: inherit; border: 1px solid var(--line); background: var(--card); color: var(--ink); border-radius: 8px; padding: 4px 10px; cursor: pointer; }
button.on { background: var(--accent); border-color: var(--accent); color: #fff; }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.toggle { display: inline-flex; gap: 4px; align-items: center; margin-left: 8px; font-size: 13px; }
.row { display: flex; align-items: flex-end; gap: 24px; padding: 8px 0; border-top: 1px dashed var(--line); }
.row.wrap { flex-wrap: wrap; }
.row-title { width: 150px; align-self: center; font-weight: 600; display: flex; flex-direction: column; }
.row-title small { font-weight: 400; color: var(--muted); font-size: 11.5px; }
figure { margin: 0; display: flex; flex-direction: column; align-items: center; gap: 4px; }
figcaption { color: var(--muted); font-size: 11.5px; text-align: center; max-width: 170px; }
.host { display: block; }
.mock { display: grid; grid-template-columns: 170px 1fr; border: 1px solid var(--line); border-radius: 12px; overflow: hidden; height: 430px; position: relative; }
.mock aside { border-right: 1px solid var(--line); padding: 10px; background: color-mix(in srgb, var(--bg) 60%, var(--card)); }
.mock aside ul { list-style: none; padding: 0; margin: 6px 0; } .mock aside li { padding: 6px 8px; border-radius: 6px; font-size: 13px; }
.mock aside li.flash { background: color-mix(in srgb, #22c55e 25%, transparent); }
.side-title { color: var(--muted); font-size: 12px; }
.mock main { display: flex; flex-direction: column; padding: 10px 14px; gap: 8px; min-width: 0; }
.mock header { display: flex; gap: 10px; align-items: center; } .status { color: var(--muted); font-size: 12px; }
.timeline { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; padding-right: 4px; }
.msg { background: color-mix(in srgb, var(--bg) 70%, var(--card)); border-radius: 10px; padding: 6px 10px; max-width: 75%; }
.msg.user { align-self: flex-end; background: color-mix(in srgb, var(--accent) 18%, var(--card)); }
.prompt { border: 1px solid #f59e0b; border-radius: 10px; padding: 8px 10px; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.hidden { display: none; }
.composer { display: flex; gap: 8px; } .composer textarea { flex: 1; font: inherit; border: 1px solid var(--line); border-radius: 10px; padding: 6px 8px; background: var(--card); color: var(--ink); resize: none; }
.drop { border: 1.5px dashed var(--line); border-radius: 10px; padding: 6px; text-align: center; color: var(--muted); font-size: 12.5px; }
.drop.over { border-color: var(--accent); color: var(--accent); }
.toast { position: absolute; right: 24px; top: 24px; background: var(--ink); color: var(--bg); border-radius: 8px; padding: 6px 12px; }
.log { color: var(--muted); font-size: 12px; margin: 0; padding-left: 18px; min-height: 60px; }
body.capture { padding: 16px; } .cap-row { display: flex; gap: 22px; align-items: center; padding: 8px 12px; background: var(--card); border-radius: 12px; margin: 8px 0; width: max-content; }
.cap-title { width: 120px; font-weight: 600; display: flex; flex-direction: column; } .cap-title small { color: var(--muted); font-weight: 400; }
.cap-row figure { flex-direction: row; align-items: center; gap: 10px; } .cap-row figcaption { writing-mode: vertical-rl; }
.small { width: 32px; height: 32px; }
`;

const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lumi 角色引擎预览</title><style>${css}</style></head>
<body><script>${script}</script></body>
</html>`;

NodeFS.mkdirSync(NodePath.dirname(out), { recursive: true });
NodeFS.writeFileSync(out, html);
console.log(
  `${out} (${(html.length / 1024).toFixed(0)} KB, old renderer: ${withOld ? oldDir : "none"})`,
);
