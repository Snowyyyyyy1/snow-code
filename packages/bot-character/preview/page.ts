// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- A standalone browser preview page with no Effect runtime.
import { characterRenderer as oldRenderer } from "old-character";

import {
  Character,
  CHARACTER_EVENTS,
  CHARACTER_STATES,
  type CharacterEvent,
  type CharacterLook,
  type CharacterState,
} from "../src/character.ts";
import { sceneToSvg } from "../src/scene.ts";
import { STATES } from "../src/states.ts";
import {
  type CharacterHandle,
  COLORS,
  mount,
  releaseAttention,
  reportAttention,
  reportPresence,
  SHAPES,
} from "../src/web.ts";
import { type Moment, sampleFrames, stateMoments } from "./frames.ts";

const LABEL: Record<CharacterState, string> = {
  idle: "待机",
  thinking: "思考",
  working: "工作中",
  browsing: "浏览网页",
  searching: "搜索",
  reading: "读文件",
  viewing: "看图片",
  editing: "改文件",
  testing: "跑测试",
  building: "构建",
  committing: "提交",
  operating: "操作设备",
  delegating: "派活",
  recalling: "回忆",
  remembering: "记住",
  consulting: "咨询",
  handingOff: "移交",
  needsApproval: "等批准",
  needsAnswer: "等回答",
  failed: "失败",
  arrived: "开工（过渡）",
  finished: "完成（过渡）",
};

const EVENT_LABEL: Record<CharacterEvent, string> = {
  testPassed: "测试通过",
  testFailed: "测试失败",
  resultReturned: "结果回来",
  userReplied: "用户回复",
};

const GROUPS: ReadonlyArray<readonly [string, ReadonlyArray<CharacterState>]> = [
  ["休息与思考", ["idle", "thinking", "working"]],
  [
    "10 种工作状态（有图形）",
    [
      "browsing",
      "searching",
      "reading",
      "viewing",
      "editing",
      "testing",
      "building",
      "committing",
      "operating",
      "delegating",
    ],
  ],
  ["记忆与协作", ["recalling", "remembering", "consulting", "handingOff"]],
  ["等用户与结果", ["needsApproval", "needsAnswer", "failed"]],
  ["过渡动作", ["arrived", "finished"]],
];

const MOMENT_LABEL: Record<Moment, string> = { start: "开始", mid: "进行", end: "结束" };
const SIZES = [160, 56, 32, 24] as const;
// Old engine: the states its private state map knows; the rest fall back to its generic work.
const OLD_STATES = new Set<string>([
  "idle",
  "thinking",
  "working",
  "searching",
  "recalling",
  "remembering",
  "consulting",
  "handingOff",
  "needsApproval",
  "needsAnswer",
  "failed",
  "arrived",
  "finished",
]);
// The preview shortens how long the user must be away before the character gets drowsy.
const TIMINGS = { restless: 6, drowsy: 14, doze: 22, awayDrowsy: 2, awayDoze: 6 };
const BEAT_MS = 1600;

type Child = Node | string | null | undefined | false;
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<string, string>> = {},
  ...children: ReadonlyArray<Child>
) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props))
    if (value !== undefined) element.setAttribute(name, value);
  for (const child of children) if (child) element.append(child);
  return element;
}

const busy = (state: CharacterState) => state !== "idle" && state !== "failed";

let look: CharacterLook = { shape: "blob", color: "blue" };
let activity: CharacterState = "idle";
let shown: CharacterState = "idle";
let beatTimer: ReturnType<typeof setTimeout> | undefined;
let reduced = false;
const newHandles: Array<{ handle: CharacterHandle; size: number }> = [];
const oldHandles: Array<{
  handle: { update(frame: unknown): void; destroy(): void };
  size: number;
}> = [];
let demo: CharacterHandle | null = null;

const frameFor = (size: number, state: CharacterState) => ({
  look,
  size,
  state: size >= 28 ? state : ("idle" as const),
});

function showState(state: CharacterState) {
  shown = state;
  for (const { handle, size } of newHandles) handle.update(frameFor(size, state));
  for (const { handle, size } of oldHandles) {
    const old = OLD_STATES.has(state) ? state : "working";
    handle.update({ look, size, state: size >= 28 ? old : "idle" });
  }
  demo?.update({ look, size: 56, state });
  render();
}

/** Sets the activity like the app does: a beat plays for 1.6 s when work starts or ends. */
function setActivity(next: CharacterState, beats = true) {
  const previous = activity;
  activity = next;
  clearTimeout(beatTimer);
  const beat =
    !beats || next === "arrived" || next === "finished"
      ? null
      : !busy(previous) && busy(next)
        ? "arrived"
        : busy(previous) && next === "idle"
          ? "finished"
          : null;
  if (beat === null) return showState(next);
  showState(beat);
  beatTimer = setTimeout(() => showState(activity), BEAT_MS);
}

function react(event: CharacterEvent) {
  for (const { handle } of newHandles) handle.react(event);
  demo?.react(event);
}

const controls = el("section", { class: "card" });
const compare = el("section", { class: "card" });
const phases = el("section", { class: "card" });
const glyphSheet = el("section", { class: "card" });
const attentionDemo = el("section", { class: "card" });
let beatsOn = true;

function buildControls() {
  controls.replaceChildren(
    el("h2", {}, "状态"),
    ...GROUPS.map(([title, states]) =>
      el(
        "div",
        { class: "group" },
        el("span", { class: "group-title" }, title),
        ...states.map((state) => {
          const button = el(
            "button",
            { "data-state": state, class: state === activity ? "on" : "" },
            LABEL[state],
          );
          button.addEventListener("click", () => setActivity(state, beatsOn));
          return button;
        }),
      ),
    ),
    el("h2", {}, "事件反应"),
    el(
      "div",
      { class: "group" },
      ...CHARACTER_EVENTS.map((event) => {
        const button = el("button", { "data-event": event }, EVENT_LABEL[event]);
        button.addEventListener("click", () => react(event));
        return button;
      }),
    ),
    el("h2", {}, "外观与环境"),
    el(
      "div",
      { class: "group" },
      shapeSelect(),
      colorSelect(),
      toggle("模拟 app 节拍（开工/完成过渡）", beatsOn, (on) => (beatsOn = on)),
      toggle("减少动态效果", reduced, setReduced),
      toggle("深色背景", false, (on) => document.body.classList.toggle("dark", on)),
    ),
  );
}

function toggle(label: string, value: boolean, onChange: (on: boolean) => void) {
  const input = el("input", { type: "checkbox" });
  input.checked = value;
  input.addEventListener("change", () => onChange(input.checked));
  return el("label", { class: "toggle" }, input, label);
}

function select(
  options: ReadonlyArray<{ id: string; label: string }>,
  value: string,
  onChange: (id: string) => void,
) {
  const element = el(
    "select",
    {},
    ...options.map((option) => el("option", { value: option.id }, option.label)),
  );
  element.value = value;
  element.addEventListener("change", () => onChange(element.value));
  return element;
}

const shapeSelect = () => select(SHAPES, look.shape, (shape) => setLook({ ...look, shape }));
const colorSelect = () => select(COLORS, look.color, (color) => setLook({ ...look, color }));

function setLook(next: CharacterLook) {
  look = next;
  buildCompare();
  showState(shown);
  buildGlyphSheet();
}

function setReduced(on: boolean) {
  reduced = on;
  buildCompare();
  buildDemo();
  showState(shown);
}

function host(size: number) {
  return el("div", { class: "host", style: `width:${size}px;height:${size}px` });
}

function buildCompare() {
  for (const { handle } of newHandles) handle.destroy();
  for (const { handle } of oldHandles) handle.destroy();
  newHandles.length = 0;
  oldHandles.length = 0;
  const row = (title: string, note: string) =>
    el("div", { class: "row" }, el("div", { class: "row-title" }, title, el("small", {}, note)));
  const fresh = row("新引擎", "@t3tools/bot-character");
  const old = row(
    "旧引擎",
    oldRenderer ? "private/character（对比用）" : "本机没有 private/character",
  );
  for (const size of SIZES) {
    const a = host(size);
    fresh.append(
      el(
        "figure",
        {},
        a,
        el("figcaption", {}, `${size}px${size < 28 ? "（app 规则：静止，只眨眼）" : ""}`),
      ),
    );
    newHandles.push({
      handle: mount(a, frameFor(size, shown), {
        seed: `cmp-${size}`,
        timings: TIMINGS,
        reducedMotion: reduced,
      }),
      size,
    });
    const b = host(size);
    old.append(el("figure", {}, b, el("figcaption", {}, `${size}px`)));
    if (oldRenderer) {
      const state = OLD_STATES.has(shown) ? shown : "working";
      oldHandles.push({
        handle: oldRenderer.mount(b, { look, size, state: size >= 28 ? state : "idle" }),
        size,
      });
    }
  }
  compare.replaceChildren(
    el("h2", {}, "新旧对比（同一状态，四种尺寸）"),
    el(
      "p",
      { class: "hint" },
      "旧引擎不认识的状态按它的通用「working」显示；旧引擎没有事件反应和注意力。",
    ),
    fresh,
    old,
  );
}

function render() {
  for (const button of controls.querySelectorAll<HTMLButtonElement>("button[data-state]")) {
    button.classList.toggle("on", button.dataset.state === shown);
  }
  const spec = STATES[shown];
  const moments = stateMoments(shown);
  const frames = sampleFrames(shown, look, 120);
  const describe = [
    spec.enter ? `开始 ${spec.enter.duration.toFixed(2)}s` : "开始：无单独动作",
    spec.glyph
      ? `进行：身体 ⇄ 图形「${spec.glyph}」循环`
      : spec.loop
        ? "进行：持续小动作"
        : "进行：静止",
    spec.rest !== undefined
      ? `${spec.rest}s 后静下来${spec.nudge ? "，偶尔催一下" : ""}`
      : "一直在动（工作中）",
    spec.exit ? `结束 ${spec.exit.duration.toFixed(2)}s（与下一状态重叠）` : "结束：直接接下一状态",
    `表情变化：${spec.arc.map(([at, face]) => `${at}s ${face}`).join(" → ")}`,
  ];
  phases.replaceChildren(
    el("h2", {}, `阶段帧：${LABEL[shown]}`),
    el("p", { class: "hint" }, describe.join(" · ")),
    el(
      "div",
      { class: "row" },
      ...(["start", "mid", "end"] as const).map((moment) => {
        const figure = el(
          "figure",
          {},
          el("figcaption", {}, `${MOMENT_LABEL[moment]} · ${moments[moment].toFixed(2)}s`),
        );
        figure.insertAdjacentHTML("afterbegin", frames[moment]);
        return figure;
      }),
    ),
  );
}

function buildGlyphSheet() {
  const states = GROUPS[1]![1];
  const cells = states.map((state) => {
    const figure = el("figure", {}, el("figcaption", {}, LABEL[state]));
    for (const size of [32, 56]) {
      const character = new Character({ look, size, reducedMotion: true, state });
      character.step(0);
      figure.insertAdjacentHTML(
        "afterbegin",
        sceneToSvg(character.scene(`g-${state}-${size}`), size),
      );
    }
    return figure;
  });
  glyphSheet.replaceChildren(
    el("h2", {}, "图形表：32px 与 56px"),
    el("p", { class: "hint" }, "每个工作状态的图形由身体变出来，32px 下也要能认出。"),
    el("div", { class: "row wrap" }, ...cells),
  );
}

const log = el("ol", { class: "log" });
function note(text: string) {
  log.prepend(el("li", {}, `${new Date().toLocaleTimeString()} ${text}`));
  while (log.children.length > 8) log.lastElementChild?.remove();
}

// Rebuilding the demo (reduced motion toggle) tears down what the previous build left running.
let demoCleanup: Array<() => void> = [];

function buildDemo() {
  demo?.destroy();
  for (const cleanup of demoCleanup) cleanup();
  demoCleanup = [];
  const avatar = host(56);
  const status = el("div", { class: "status" });
  const threads = ["整理周报", "修复登录", "调研 Rive", "子线程：写测试", "子线程：截图"].map(
    (title) => el("li", {}, title),
  );
  const timeline = el(
    "div",
    { class: "timeline" },
    ...["早上好，我把昨天的任务整理好了。", "可以先看一下第 2 项吗？", "好的，我来处理。"].map(
      (text, index) => el("div", { class: index === 1 ? "msg user" : "msg" }, text),
    ),
  );
  const composer = el("textarea", {
    placeholder: "在这里打字：它会看向输入框，跟着节奏点头；停下来会露出期待的样子",
    rows: "2",
  });
  const send = el("button", { class: "primary" }, "发送");
  const drop = el("div", { class: "drop" }, "把文件拖到这里");
  const card = el("div", { class: "prompt hidden" });

  const rect = (element: { getBoundingClientRect(): DOMRect }) => {
    const box = element.getBoundingClientRect();
    return { x: box.left, y: box.top, width: box.width, height: box.height };
  };
  const centre = (element: Element) => {
    const box = element.getBoundingClientRect();
    return [box.left + box.width / 2, box.top + box.height / 2] as const;
  };

  composer.addEventListener("input", () =>
    reportAttention({ id: "composer", kind: "typing", rect: rect(composer) }),
  );
  const sendMessage = () => {
    const text = composer.value.trim() || "（空消息）";
    const message = el("div", { class: "msg user" }, text);
    timeline.append(message);
    timeline.scrollTop = timeline.scrollHeight;
    reportAttention({ kind: "send", point: centre(composer), to: centre(message) });
    if (activity === "needsAnswer") {
      demo?.react("userReplied");
      card.classList.add("hidden");
      reportAttentionRelease();
    }
    composer.value = "";
    note("发送：目光跟着消息移到时间线");
    setTimeout(() => setActivity("thinking", beatsOn), 700);
    setTimeout(() => stream(), 2600);
  };
  send.addEventListener("click", sendMessage);
  composer.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
    }
  });

  const stream = () => {
    const message = el("div", { class: "msg" }, "");
    timeline.append(message);
    const words =
      "好的，我看了一下：第 2 项需要先跑一遍测试，再把结果整理成表格。我已经开始了，有问题会叫你。".split(
        "",
      );
    let index = 0;
    note("AI 流式输出：看向正在生成的文字");
    const timer = setInterval(() => {
      // A rebuilt demo dropped this message: stop without touching the new one.
      if (!message.isConnected) return clearInterval(timer);
      message.textContent += words[index] ?? "";
      index += 1;
      timeline.scrollTop = timeline.scrollHeight;
      reportAttention({ id: "stream", kind: "streaming", rect: rect(message) });
      if (index >= words.length) {
        clearInterval(timer);
        setActivity("idle", beatsOn);
      }
    }, 70);
  };

  const reportAttentionRelease = () => releaseAttention("prompt");
  const ask = (kind: "needsApproval" | "needsAnswer") => {
    card.replaceChildren(
      el(
        "strong",
        {},
        kind === "needsApproval" ? "Lumi 想运行：pnpm test" : "Lumi 在问：要先修哪一项？",
      ),
      kind === "needsApproval"
        ? el("button", { class: "primary" }, "批准")
        : el("span", { class: "hint" }, "在下面输入框回答"),
    );
    card.classList.remove("hidden");
    card.querySelector("button")?.addEventListener("click", () => {
      card.classList.add("hidden");
      reportAttentionRelease();
      note("已批准：回到工作");
      setActivity("testing", beatsOn);
    });
    requestAnimationFrame(() =>
      reportAttention({ id: "prompt", kind: "prompt", rect: rect(card) }),
    );
    setActivity(kind, beatsOn);
    note(
      kind === "needsApproval"
        ? "请求批准：看向批准卡片，再回头看你"
        : "提问：看向提问卡片，再回头看你",
    );
  };

  const button = (label: string, action: () => void) => {
    const element = el("button", {}, label);
    element.addEventListener("click", action);
    return element;
  };
  const actions = el(
    "div",
    { class: "group" },
    button("请求批准", () => ask("needsApproval")),
    button("提一个问题", () => ask("needsAnswer")),
    button("子线程完成", () => {
      const item = threads[3]!;
      item.classList.add("flash");
      setTimeout(() => item.classList.remove("flash"), 1200);
      reportAttention({ kind: "notice", rect: rect(item) });
      demo?.react("resultReturned");
      note("子线程完成：瞥一眼侧栏");
    }),
    button("新通知", () => {
      const toast = el("div", { class: "toast" }, "新通知");
      attentionDemo.append(toast);
      reportAttention({ kind: "notice", rect: rect(toast) });
      setTimeout(() => toast.remove(), 1500);
      note("通知：瞥一眼通知出现的位置");
    }),
    button("模拟窗口失焦", () => {
      reportPresence(false);
      note("窗口失焦：2s 后犯困，6s 后打盹（预览缩短了时间）");
    }),
    button("回来", () => {
      reportPresence(true);
      note("用户回来：惊醒，打个招呼");
    }),
  );

  timeline.addEventListener(
    "scroll",
    () => reportAttention({ id: "scroll", kind: "scroll", rect: rect(timeline) }),
    { passive: true },
  );
  const onSelection = () => {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || !timeline.contains(selection.anchorNode)) return;
    reportAttention({ id: "selection", kind: "selection", rect: rect(selection.getRangeAt(0)) });
  };
  document.addEventListener("selectionchange", onSelection);
  demoCleanup.push(() => document.removeEventListener("selectionchange", onSelection));
  drop.addEventListener("dragover", (event) => {
    event.preventDefault();
    drop.classList.add("over");
    reportAttention({ id: "drop", kind: "drop", rect: rect(drop) });
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("over");
    note("文件放下");
  });

  attentionDemo.replaceChildren(
    el("h2", {}, "注意力演示（模拟界面）"),
    el(
      "p",
      { class: "hint" },
      "鼠标移动它会跟着看；鼠标停在头像上它会看你并有点害羞；打字、发送、滚动、选中文字、拖文件、批准卡片、侧栏完成和通知都会引起它注意。静置 6s 东张西望，14s 犯困，22s 打盹。",
    ),
    actions,
    el(
      "div",
      { class: "mock" },
      el("aside", {}, el("div", { class: "side-title" }, "线程"), el("ul", {}, ...threads)),
      el(
        "main",
        {},
        el("header", {}, avatar, el("div", {}, el("strong", {}, "Lumi"), status)),
        timeline,
        card,
        el("div", { class: "composer" }, composer, send),
        drop,
      ),
    ),
    el("h3", {}, "注意力日志"),
    log,
  );
  demo = mount(
    avatar,
    { look, size: 56, state: shown },
    { seed: "demo", timings: TIMINGS, reducedMotion: reduced },
  );
  const statusTimer = setInterval(() => {
    const snapshot = demo?.inspect();
    if (!snapshot) return;
    status.textContent = `${LABEL[snapshot.state]} · 表情 ${snapshot.face}${snapshot.mood ? ` · 情绪 ${snapshot.mood}` : ""}${snapshot.glyph ? ` · 图形 ${snapshot.glyph}` : ""}`;
  }, 200);
  demoCleanup.push(() => clearInterval(statusTimer));
}

function capture() {
  document.body.classList.add("capture");
  const rows = CHARACTER_STATES.map((state) => {
    const big = sampleFrames(state, look, 160);
    const small = sampleFrames(state, look, 32);
    const row = el(
      "div",
      { class: "cap-row", id: `cap-${state}` },
      el("div", { class: "cap-title" }, LABEL[state], el("small", {}, state)),
    );
    for (const moment of ["start", "mid", "end"] as const) {
      const figure = el("figure", {}, el("figcaption", {}, MOMENT_LABEL[moment]));
      figure.insertAdjacentHTML(
        "afterbegin",
        `${big[moment]}<div class="small">${small[moment]}</div>`,
      );
      row.append(figure);
    }
    return row;
  });
  document.body.replaceChildren(
    el("h1", {}, "Lumi 新引擎：每个状态的开始、进行、结束（160px 与 32px）"),
    ...rows,
  );
}

if (location.hash === "#capture") capture();
else {
  document.body.replaceChildren(
    el("h1", {}, "Lumi 角色引擎预览"),
    el("p", { class: "hint" }, "第 1 阶段：只在预览里跑，尚未接入 app。"),
    controls,
    compare,
    phases,
    attentionDemo,
    glyphSheet,
  );
  buildControls();
  buildCompare();
  buildGlyphSheet();
  buildDemo();
  render();
}

Object.assign(window, {
  __preview: {
    setActivity,
    react,
    showState,
    reportAttention,
    reportPresence,
    inspect: () => demo?.inspect(),
  },
});
