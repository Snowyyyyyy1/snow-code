import type {
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
  ToolActivitySurface,
} from "@t3tools/contracts";
import { mediaMimeType } from "@t3tools/shared/mediaPreview";

import { type EnvironmentThreadShell, threadRuntimeIsActive } from "./state/models.ts";

/** What a bot is doing, as its avatar shows it. */
export type BotActivity =
  | "idle"
  | "thinking"
  | "working"
  | "browsing"
  | "searching"
  | "reading"
  | "viewing"
  | "editing"
  | "testing"
  | "building"
  | "committing"
  | "operating"
  | "delegating"
  | "recalling"
  | "remembering"
  | "consulting"
  | "handingOff"
  | "needsApproval"
  | "needsAnswer"
  | "failed";

/** A short beat an avatar plays as its bot starts or finishes work, before it shows the activity. */
export type BotActivityBeat = "arrived" | "finished";

export type BotAvatarState = BotActivity | BotActivityBeat;

export const BOT_ACTIVITY_BEAT_MS = 1600;

/** What one running work item shows: never a wait on the user, a failure or plain thinking. */
export type BotWorkActivity = Exclude<
  BotActivity,
  "idle" | "thinking" | "needsApproval" | "needsAnswer" | "failed"
>;

// Bare tool names, lower-cased, across providers: Claude's built-ins, Codex and ACP agents' file
// tools, MCP servers' common names, and Snow Code's own bot and thread tools.
const TOOL_ACTIVITY: Readonly<Record<string, BotWorkActivity>> = {
  recall: "recalling",
  memory_search: "recalling",
  memory_read: "recalling",
  memory_list: "recalling",
  memory_write: "remembering",
  memory_delete: "remembering",
  bot_consult: "consulting",
  bot_handoff: "handingOff",
  webfetch: "browsing",
  web_fetch: "browsing",
  fetch: "browsing",
  fetch_url: "browsing",
  websearch: "browsing",
  web_search: "browsing",
  search_web: "browsing",
  grep: "searching",
  glob: "searching",
  grep_search: "searching",
  file_search: "searching",
  find_files: "searching",
  search_files: "searching",
  codebase_search: "searching",
  search_code: "searching",
  read: "reading",
  readfile: "reading",
  read_file: "reading",
  read_text_file: "reading",
  read_multiple_files: "reading",
  read_many_files: "reading",
  get_file_contents: "reading",
  notebookread: "reading",
  ls: "reading",
  list_dir: "reading",
  list_directory: "reading",
  list_files: "reading",
  view_image: "viewing",
  viewimage: "viewing",
  read_image: "viewing",
  edit: "editing",
  write: "editing",
  multiedit: "editing",
  notebookedit: "editing",
  apply_patch: "editing",
  edit_file: "editing",
  write_file: "editing",
  create_file: "editing",
  str_replace_editor: "editing",
  str_replace_based_edit_tool: "editing",
  git_commit: "committing",
  git_push: "committing",
  create_pull_request: "committing",
  pull_request_create: "committing",
  merge_pull_request: "committing",
  push_files: "committing",
  computer: "operating",
  agent: "delegating",
  task: "delegating",
  sendmessage: "delegating",
  spawn_agent: "delegating",
  delegate_task: "delegating",
  t3_thread_launch: "delegating",
  t3_thread_send: "delegating",
  create_threads: "delegating",
};

// Tools that run a shell command an agent passes in `input.command`, classified like a command item.
const SHELL_TOOLS: ReadonlySet<string> = new Set([
  "bash",
  "shell",
  "terminal",
  "run_command",
  "run_shell_command",
  "run_terminal_cmd",
  "exec_command",
  "execute_command",
]);

const BROWSER_SERVER = /browser|chrome|playwright|puppeteer|firefox|webkit/;
const DEVICE_SERVER = /computer|cua|vmpal|device|simulator|android/;

const WORK_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "file_change",
  "dynamic_tool",
  "web_search",
  "file_search",
  "subagent",
]);

/**
 * A tool name split into its server and bare tool, lower-cased. Providers name MCP tools
 * `mcp__server__tool`, `server.tool`, `server/tool` or `server:tool`.
 */
export function toolNameParts(toolName: string): {
  readonly server: string | null;
  readonly tool: string;
} {
  const name = toolName.toLowerCase();
  if (name.startsWith("mcp__")) {
    const [, server = "", ...rest] = name.split("__");
    return { server, tool: rest.join("__") || server };
  }
  const cut = Math.max(name.lastIndexOf("."), name.lastIndexOf("/"), name.lastIndexOf(":"));
  return cut < 0
    ? { server: null, tool: name }
    : { server: name.slice(0, cut), tool: name.slice(cut + 1) };
}

const stringField = (input: unknown, ...keys: ReadonlyArray<string>): string | null => {
  if (typeof input !== "object" || input === null) return null;
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
};

/** The activity a dynamic tool call shows, or null when its name says nothing more than work. */
export function botToolActivity(toolName: string, input?: unknown): BotWorkActivity | null {
  const { server, tool } = toolNameParts(toolName);
  const known = TOOL_ACTIVITY[tool];
  if (SHELL_TOOLS.has(tool)) {
    const command = stringField(input, "command", "cmd");
    return command === null ? null : botCommandActivity(command);
  }
  if (tool.includes("screenshot")) return "viewing";
  const path = stringField(input, "file_path", "path", "filePath");
  if (known === "reading" && path !== null && mediaMimeType(path)?.startsWith("image/")) {
    return "viewing";
  }
  if (server !== null && BROWSER_SERVER.test(server)) return "browsing";
  if (server !== null && DEVICE_SERVER.test(server)) return "operating";
  if (known) return known;
  if (tool.startsWith("browser_") || tool.startsWith("preview_")) return "browsing";
  if (/^(?:computer|device|vmpal)_/.test(tool)) return "operating";
  if (/^git_(?:status|diff|log|show|blame)$/.test(tool)) return "reading";
  if (tool.startsWith("git_")) return "committing";
  return null;
}

// When a command line runs several steps, the one that says most about the work wins: a test run
// after an install is testing, a search piped into `head` is searching.
const COMMAND_PRIORITY: ReadonlyArray<BotWorkActivity> = [
  "testing",
  "building",
  "committing",
  "operating",
  "browsing",
  "editing",
  "viewing",
  "searching",
  "reading",
];

const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh"]);
// Words that run the rest of the line as its own command.
const PASS_THROUGH = new Set([
  "sudo",
  "env",
  "time",
  "nice",
  "nohup",
  "exec",
  "command",
  "builtin",
  "caffeinate",
  "xargs",
  "npx",
  "pnpx",
  "bunx",
  "rtk",
  "proxy",
]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun", "deno", "vp"]);
const TEST_RUNNERS = new Set([
  "vitest",
  "jest",
  "pytest",
  "mocha",
  "ava",
  "cypress",
  "phpunit",
  "rspec",
  "nextest",
  "tsc",
  "eslint",
  "oxlint",
  "biome",
  "ruff",
  "mypy",
  "pyright",
  "swiftlint",
  "shellcheck",
  "knip",
  "unittest",
]);
const BUILD_TOOLS = new Set([
  "make",
  "cmake",
  "ninja",
  "gcc",
  "clang",
  "cc",
  "rustc",
  "swiftc",
  "javac",
  "esbuild",
  "webpack",
  "rollup",
  "tsup",
  "tuist",
  "xcodebuild",
  "gradle",
  "gradlew",
  "mvn",
  "brew",
  "pip",
  "pip3",
  "apt",
  "apt-get",
  "dnf",
  "yum",
  "gem",
  "bundle",
  "pod",
  "eas",
]);
const SEARCH_TOOLS = new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "ag",
  "ack",
  "fd",
  "find",
  "locate",
  "mdfind",
  "sg",
  "ast-grep",
]);
const READ_TOOLS = new Set([
  "cat",
  "bat",
  "head",
  "tail",
  "less",
  "more",
  "nl",
  "wc",
  "ls",
  "tree",
  "stat",
  "file",
  "jq",
  "yq",
  "xxd",
  "hexdump",
  "od",
  "awk",
  "sed",
  "diff",
]);
const EDIT_TOOLS = new Set([
  "apply_patch",
  "patch",
  "tee",
  "cp",
  "mv",
  "rm",
  "mkdir",
  "touch",
  "prettier",
  "oxfmt",
  "gofmt",
  "swiftformat",
]);
const WEB_TOOLS = new Set([
  "curl",
  "wget",
  "http",
  "https",
  "xh",
  "aria2c",
  "lynx",
  "w3m",
  "agent-browser",
  "ego-browser",
]);
const DEVICE_TOOLS = new Set(["adb", "idb", "agent-device", "cua-driver", "osascript"]);
const VIEW_TOOLS = new Set(["screencapture", "qlmanage"]);
const GIT_READS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "ls-files",
  "rev-parse",
  "shortlog",
  "reflog",
]);
const GH_READS = new Set(["view", "list", "diff", "status", "checks", "watch"]);
// Flags of a package manager that take the next word as their value.
const PM_VALUE_FLAGS = new Set([
  "-C",
  "--dir",
  "-F",
  "--filter",
  "--prefix",
  "-w",
  "--workspace",
  "--cwd",
]);
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree"]);

const TEST_SCRIPT =
  /(?:^|[-:_/.])(?:test|tests|spec|e2e|check|checks|lint|typecheck|tsc)(?:$|[-:_/.])|snow-fast-check/;
const BUILD_SCRIPT =
  /(?:^|[-:_/.])(?:build|compile|bundle|install|prebuild|dist|package|pack)(?:$|[-:_/.])/;
const FORMAT_SCRIPT = /(?:^|[-:_/.])(?:fmt|format)(?:$|[-:_/.])/;
const PM_INSTALL = new Set([
  "install",
  "i",
  "add",
  "ci",
  "update",
  "up",
  "upgrade",
  "remove",
  "rm",
  "uninstall",
  "link",
]);
// `>` or `>>` into a file: not `2>&1`, not `/dev/null`.
const WRITES_FILE = /(?:^|[^0-9&>])>>?\s*(?!&|\/dev\/null)[^\s>]/;

/** Shell words, with quotes removed. Good enough to read a command's verbs, not to run it. */
function shellWords(text: string): Array<string> {
  const words: Array<string> = [];
  let word = "";
  let quote: string | null = null;
  let started = false;
  for (const char of text) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started || word) words.push(word);
      word = "";
      started = false;
    } else {
      word += char;
    }
  }
  if (started || word) words.push(word);
  return words;
}

/**
 * A command line split into the simple commands it runs, at unquoted `&&`, `||`, `;`, `|`, `&`
 * and newlines. A heredoc's body is data, not commands, so it is skipped.
 */
function commandSteps(text: string): Array<string> {
  const steps: Array<string> = [];
  let step = "";
  let quote: string | null = null;
  let heredoc: string | null = null;
  const lines = text.split("\n");
  for (const line of lines) {
    if (heredoc !== null) {
      if (line.trim() === heredoc) heredoc = null;
      continue;
    }
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index]!;
      if (quote !== null) {
        if (char === quote) quote = null;
        step += char;
      } else if (char === "'" || char === '"') {
        quote = char;
        step += char;
      } else if (char === ";" || char === "|" || char === "&") {
        // `2>&1` and `&>` redirect; they do not end a step.
        if (char === "&" && (line[index - 1] === ">" || line[index + 1] === ">")) {
          step += char;
          continue;
        }
        steps.push(step);
        step = "";
        if (line[index + 1] === char) index += 1;
      } else {
        step += char;
      }
    }
    if (quote === null) {
      const opened = /<<-?\s*['"]?([A-Za-z_][\w-]*)['"]?/.exec(step);
      if (opened) heredoc = opened[1]!;
      steps.push(step);
      step = "";
    } else {
      step += "\n";
    }
  }
  steps.push(step);
  return steps.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

const basename = (word: string) => word.slice(word.lastIndexOf("/") + 1);

const scriptActivity = (name: string): BotWorkActivity | null =>
  TEST_SCRIPT.test(name)
    ? "testing"
    : FORMAT_SCRIPT.test(name)
      ? "editing"
      : BUILD_SCRIPT.test(name)
        ? "building"
        : null;

/** A package manager's verb: `pnpm --filter web test`, `npm run build`, `pnpm exec vitest`. */
/** The index of the first word that is not a flag, skipping the values of `valueFlags`. */
function verbIndex(words: ReadonlyArray<string>, valueFlags: ReadonlySet<string>): number {
  let index = 0;
  while (index < words.length && words[index]!.startsWith("-")) {
    index += valueFlags.has(words[index]!) ? 2 : 1;
  }
  return index;
}

function packageManagerActivity(words: ReadonlyArray<string>): BotWorkActivity | null {
  const index = verbIndex(words, PM_VALUE_FLAGS);
  const verb = words[index];
  if (verb === undefined) return null;
  const rest = words.slice(index + 1);
  if (verb === "run" || verb === "run-script") {
    const script = rest.find((word) => !word.startsWith("-"));
    return script === undefined ? null : scriptActivity(script);
  }
  if (verb === "exec" || verb === "x" || verb === "dlx") return wordsActivity(rest);
  if (verb === "test" || verb === "t" || verb === "check" || verb === "lint") return "testing";
  if (verb === "fmt") return "editing";
  if (verb === "build" || PM_INSTALL.has(verb)) return "building";
  // `pnpm vitest`, `bun scripts/check.ts`: a binary or a file, else a package script by name.
  return wordsActivity([verb, ...rest]) ?? scriptActivity(basename(verb));
}

/** One simple command's activity, from its words. */
function wordsActivity(input: ReadonlyArray<string>): BotWorkActivity | null {
  let words = input;
  // Leading `NAME=value` assignments and `timeout 30` set the stage; the command follows.
  while (words.length > 0) {
    const first = words[0]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) words = words.slice(1);
    else if (first === "timeout" || first === "gtimeout") words = words.slice(2);
    else if (PASS_THROUGH.has(basename(first))) {
      words = words.slice(1);
      while (words[0]?.startsWith("-")) words = words.slice(1);
    } else break;
  }
  const [head, ...args] = words;
  if (head === undefined) return null;
  const name = basename(head);
  const verb = args.find((word) => !word.startsWith("-"));

  if (SHELLS.has(name)) {
    const script = args.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
    return script >= 0 && args[script + 1] !== undefined
      ? botCommandActivity(args[script + 1]!)
      : null;
  }
  if (PACKAGE_MANAGERS.has(name)) return packageManagerActivity(args);
  if (name === "git") {
    const verb = args[verbIndex(args, GIT_VALUE_FLAGS)];
    if (verb === undefined) return null;
    if (verb === "grep") return "searching";
    return GIT_READS.has(verb) ? "reading" : "committing";
  }
  if (name === "gh") {
    const [group, action] = args.filter((word) => !word.startsWith("-"));
    if (group === "api" || group === "search") return "reading";
    return action !== undefined && GH_READS.has(action) ? "reading" : "committing";
  }
  if (name === "cargo" || name === "go" || name === "swift") {
    if (verb === undefined) return null;
    if (/^(?:test|nextest|clippy|check|vet|bench)$/.test(verb)) return "testing";
    if (/^(?:build|install|add|fetch|get|mod|update)$/.test(verb)) return "building";
    return null;
  }
  if (
    name === "xcodebuild" &&
    args.some((word) => word === "test" || word === "test-without-building")
  ) {
    return "testing";
  }
  if (name === "make" || name === "tuist") {
    return (verb === undefined ? null : scriptActivity(verb)) ?? "building";
  }
  if (name === "just" || name === "task") return verb === undefined ? null : scriptActivity(verb);
  if (name === "docker" || name === "podman") {
    return args.includes("build") ? "building" : null;
  }
  if (name === "xcrun") {
    if (verb !== "simctl") return null;
    return args.includes("screenshot") ? "viewing" : "operating";
  }
  // Inline code (`python -c`, `node -e`) is a script with no name to read.
  if (/^python[0-9.]*$/.test(name)) {
    if (args[0] === "-m" && args[1] !== undefined) return wordsActivity(args.slice(1));
    if (args.includes("-c") || verb === undefined) return null;
    return scriptActivity(basename(verb));
  }
  if (name === "uv" || name === "poetry") {
    if (verb === "run") return wordsActivity(args.slice(args.indexOf("run") + 1));
    return verb !== undefined && /^(?:sync|add|install|lock|pip)$/.test(verb) ? "building" : null;
  }
  if (name === "node" || name === "tsx" || name === "ts-node") {
    if (args.some((word) => /^(?:-e|-p|--eval|--print)$/.test(word))) return null;
    return verb === undefined ? null : scriptActivity(basename(verb));
  }
  if (TEST_RUNNERS.has(name)) {
    if (name === "biome" && (verb === "format" || args.includes("--write"))) return "editing";
    if (name === "ruff" && verb === "format") return "editing";
    return "testing";
  }
  if (name === "sed" && args.some((word) => /^-[a-z]*i/.test(word))) return "editing";
  if (name === "perl" && args.some((word) => /^-[a-z]*i/.test(word))) return "editing";
  if (name === "prettier" && !args.includes("--write")) return "testing";
  if (BUILD_TOOLS.has(name)) return "building";
  if (EDIT_TOOLS.has(name)) return "editing";
  if (WEB_TOOLS.has(name)) return "browsing";
  if (DEVICE_TOOLS.has(name)) return "operating";
  if (VIEW_TOOLS.has(name)) return "viewing";
  if (SEARCH_TOOLS.has(name)) return "searching";
  if (READ_TOOLS.has(name)) return "reading";
  return null;
}

/**
 * The activity a shell command shows, or null when its verbs say nothing more than work. Reads
 * every step of a command line (`cd app && pnpm test`), unwraps `bash -lc '…'`, and ranks the
 * steps so the most telling one wins.
 */
export function botCommandActivity(command: string): BotWorkActivity | null {
  let best: BotWorkActivity | null = null;
  for (const step of commandSteps(command)) {
    const words = shellWords(step);
    let activity = wordsActivity(words);
    // `cat > file`, `echo … >> file`: anything that only prints, printing into a file, writes it.
    if ((activity === null || activity === "reading") && WRITES_FILE.test(step)) {
      if (/^(?:cat|echo|printf|tee|jq|sed|awk|head|tail)$/.test(basename(words[0] ?? ""))) {
        activity = "editing";
      }
    }
    if (activity === null) continue;
    if (best === null || COMMAND_PRIORITY.indexOf(activity) < COMMAND_PRIORITY.indexOf(best)) {
      best = activity;
    }
  }
  return best;
}

export interface BotLiveItem {
  readonly type: OrchestrationV2TurnItem["type"];
  readonly status: OrchestrationV2TurnItemStatus;
  readonly toolName?: string | null;
  /** A command item's command line, or a tool call's arguments. */
  readonly input?: unknown;
  readonly viewedImagePath?: string | undefined;
  readonly toolSurface?: ToolActivitySurface | undefined;
}

/** One running work item's activity. Unknown work shows as `working`. */
export function botWorkItemActivity(item: BotLiveItem): BotWorkActivity | "working" {
  switch (item.type) {
    case "web_search":
      return "browsing";
    case "file_search":
      return "searching";
    case "file_change":
      return "editing";
    case "subagent":
      return "delegating";
    case "command_execution":
      return typeof item.input === "string"
        ? (botCommandActivity(item.input) ?? "working")
        : "working";
    default:
      break;
  }
  if (item.viewedImagePath) return "viewing";
  if (item.toolSurface === "browser") return "browsing";
  const tool = item.toolName ? botToolActivity(item.toolName, item.input) : null;
  if (tool !== null) return tool;
  return item.toolSurface === "computer" ? "operating" : "working";
}

/**
 * The activity of the newest running work item, or null when none runs. Pass the active run's
 * items, oldest first; a whole thread's history makes every call scan it.
 */
export function botLiveItemActivity(items: ReadonlyArray<BotLiveItem>): BotActivity | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.status !== "running" || !WORK_ITEM_TYPES.has(item.type)) continue;
    return botWorkItemActivity(item);
  }
  return null;
}

export type BotActivityThread = Pick<
  EnvironmentThreadShell,
  "runtime" | "latestRun" | "hasPendingApprovals" | "hasPendingUserInput"
>;

/** One thread's activity. `live` refines a running thread whose items the caller has loaded. */
export function botThreadActivity(
  thread: BotActivityThread,
  live: BotActivity | null = null,
): BotActivity {
  if (thread.hasPendingApprovals) return "needsApproval";
  if (thread.hasPendingUserInput) return "needsAnswer";
  if (threadRuntimeIsActive(thread.runtime)) return live ?? "thinking";
  return thread.latestRun?.status === "failed" ? "failed" : "idle";
}

const isBusy = (activity: BotActivity) => activity !== "idle" && activity !== "failed";

const rank = (activity: BotActivity) =>
  activity === "needsApproval"
    ? 4
    : activity === "needsAnswer"
      ? 3
      : isBusy(activity)
        ? 2
        : activity === "failed"
          ? 1
          : 0;

/**
 * A bot's activity across its threads: anything that waits on the user first, then work, newest
 * thread first. A failure counts only while it is the bot's newest thread, so an old one fades.
 */
export function botActivity(
  threads: ReadonlyArray<
    BotActivityThread & Pick<EnvironmentThreadShell, "updatedAt" | "archivedAt">
  >,
): BotActivity {
  const newestFirst = threads
    .filter((thread) => thread.archivedAt === null)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  let best: BotActivity = "idle";
  newestFirst.forEach((thread, index) => {
    const activity = botThreadActivity(thread);
    if (activity === "failed" && index > 0) return;
    if (rank(activity) > rank(best)) best = activity;
  });
  return best;
}

/** The beat to play when a bot's activity changes, if any. */
export function botActivityBeat(previous: BotActivity, next: BotActivity): BotActivityBeat | null {
  if (!isBusy(previous) && isBusy(next)) return "arrived";
  if (isBusy(previous) && next === "idle") return "finished";
  return null;
}

/** A character avatar's look; ids come from the renderer that draws it. */
export interface BotCharacterLook {
  readonly shape: string;
  readonly color: string;
}

export interface BotCharacterOption {
  readonly id: string;
  readonly label: string;
}

export interface BotCharacterColor extends BotCharacterOption {
  /** A CSS color, for swatches and for the letter shown where no renderer is present. */
  readonly value: string;
}

/** What a character renderer draws: `size` is CSS pixels on web and points on mobile. */
export interface BotCharacterFrame {
  readonly look: BotCharacterLook;
  readonly state: BotAvatarState;
  readonly size: number;
  /** A still character rests and fills its box like an emoji. Unset, it stays still only when small. */
  readonly still?: boolean;
}
