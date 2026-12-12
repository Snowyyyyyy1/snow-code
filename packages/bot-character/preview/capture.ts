// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A dev script run with plain node, outside any Effect runtime.
// Screenshots a built preview with headless Chromium: each state's opening, middle and closing
// frames, the full preview page, and the attention demo after scripted input. Each demo step
// also records what the engine reports and checks it, into attention/results.json.
// Usage: node preview/capture.ts <preview.html> <out dir>
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { chromium, type Page } from "playwright";

import { CHARACTER_STATES } from "../src/types.ts";

const [input, outArg] = process.argv.slice(2);
if (!input || !outArg) throw new Error("usage: node preview/capture.ts <preview.html> <out dir>");
const url = NodeURL.pathToFileURL(NodePath.resolve(input)).href;
const out = NodePath.resolve(outArg);
const states = NodePath.join(out, "states");
const attention = NodePath.join(out, "attention");
NodeFS.mkdirSync(states, { recursive: true });
NodeFS.mkdirSync(attention, { recursive: true });

interface Snapshot {
  readonly state: string;
  readonly face: string;
  readonly mood: string | null;
  readonly gaze: readonly [number, number];
}

interface Preview {
  inspect(): Snapshot;
  setActivity(state: string, beats: boolean): void;
}

const results: Array<{ shot: string; expect: string; pass: boolean; snapshot: Snapshot }> = [];

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 2,
  });
  await page.goto(`${url}#capture`);
  for (const state of CHARACTER_STATES) {
    await page.locator(`#cap-${state}`).screenshot({ path: NodePath.join(states, `${state}.png`) });
  }
  await page.screenshot({ path: NodePath.join(out, "states-all.png"), fullPage: true });

  const live = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 2,
  });
  await live.goto(url);
  await live.waitForTimeout(500);
  await live.screenshot({ path: NodePath.join(out, "preview.png"), fullPage: true });
  await demo(live);
} finally {
  await browser.close();
}
NodeFS.writeFileSync(NodePath.join(attention, "results.json"), JSON.stringify(results, null, 2));
for (const result of results) {
  console.log(
    `${result.pass ? "PASS" : "FAIL"} ${result.shot}: ${result.expect} ${JSON.stringify(result.snapshot)}`,
  );
}
console.log(out);
if (results.some((result) => !result.pass)) process.exitCode = 1;

async function demo(page: Page) {
  const mock = page.locator(".mock");
  await mock.scrollIntoViewIfNeeded();
  const inspect = () =>
    page.evaluate(() => (window as unknown as { __preview: Preview }).__preview.inspect());
  // The avatar sits top-left of the mock: the composer is below it, the sidebar to its left.
  const shot = async (name: string, expect: string, check: (snapshot: Snapshot) => boolean) => {
    const snapshot = await inspect();
    await mock.screenshot({ path: NodePath.join(attention, `${name}.png`) });
    results.push({ shot: name, expect, pass: check(snapshot), snapshot });
  };
  const button = (name: string) => page.getByRole("button", { name, exact: true });

  await page.locator(".composer textarea").click();
  await page.keyboard.type("帮我看看第二项", { delay: 140 });
  await shot("1-typing", "looks down at the composer", (s) => s.gaze[1] > 0.2);
  await page.waitForTimeout(1900);
  await shot(
    "2-expectant-after-typing",
    "hopeful face once typing stops",
    (s) => s.face === "hopeful",
  );
  await page.keyboard.press("Enter");
  await page.waitForTimeout(350);
  await shot(
    "3-send-follows-message",
    "follows the sent message down and right",
    (s) => s.gaze[0] > 0.1 && s.gaze[1] > 0.1,
  );
  await page.waitForTimeout(3200);
  await shot(
    "4-streaming",
    "busy, looking down at the text being written",
    (s) => s.state !== "idle" && s.gaze[1] > 0.1,
  );
  await page.waitForTimeout(6000);
  await button("请求批准").click();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(2200);
  await shot(
    "5-approval-card",
    "needsApproval, looking at the card or back at the user",
    (s) =>
      s.state === "needsApproval" &&
      (s.gaze[1] > 0.1 || Math.hypot(s.gaze[0], s.gaze[1] - 0.05) < 0.15),
  );
  await page.locator(".prompt button").click();
  await page.locator(".mock header .host").hover();
  await page.waitForTimeout(500);
  await shot(
    "6-hover-shy",
    "shy, looking at the user",
    (s) => s.mood === "shy" && Math.abs(s.gaze[0]) < 0.15,
  );
  await page.mouse.move(5, 5);
  await page.waitForTimeout(2500);
  await button("子线程完成").click();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(350);
  await shot("7-thread-finished-glance", "glances left at the sidebar", (s) => s.gaze[0] < -0.2);
  await page.evaluate(() =>
    (window as unknown as { __preview: Preview }).__preview.setActivity("idle", false),
  );
  await button("模拟窗口失焦").click();
  await page.waitForTimeout(7500);
  await shot("8-dozing-when-away", "dozing while the window is away", (s) => s.mood === "dozing");
  await button("回来").click();
  await page.waitForTimeout(250);
  await shot(
    "9-wakes-and-greets",
    "wakes with a start",
    (s) => s.face === "surprised" || s.face === "happy",
  );
}
