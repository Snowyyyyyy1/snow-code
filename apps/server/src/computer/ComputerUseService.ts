// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- persistent cua-driver mcp stdio child process uses Node pipe callbacks and request timers.
import * as NodeChildProcess from "node:child_process";
import {
  type ComputerUseDriverStatus,
  type ComputerUseVirtualDisplayMode,
  DEFAULT_COMPUTER_USE_VIRTUAL_DISPLAY_MODE,
  IsoDateTime,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ServerSettings from "../serverSettings.ts";
import * as ProcessRunner from "../processRunner.ts";

const MACOS_CUA_APP_PATH = "/Applications/CuaDriver.app";
const MACOS_CUA_BINARY_PATH = `${MACOS_CUA_APP_PATH}/Contents/MacOS/cua-driver`;
const STATUS_CACHE_TTL_MS = 30_000;
const PROBE_TIMEOUT = Duration.seconds(4);
const TOOL_CALL_TIMEOUT_MS = 45_000;
const DAEMON_READY_ATTEMPTS = 6;
const DAEMON_READY_DELAY = Duration.millis(400);
const MAX_STDIO_STDERR_CHARS = 4_000;

const COMPUTER_USE_WORKFLOW_SUMMARY =
  "Workflow: default background no-focus mode (never steal focus). 1) launch_app or list_windows -> 2) get_window_state({pid, window_id}) -> 3) act by element_token (AX) or pixel (x,y) -> 4) verify_state. Only call agent_display(create/remove) for isolated multi-step GUI tests or when asked; remove displays when done.";

export type ComputerUseErrorCode =
  | "DRIVER_UNAVAILABLE"
  | "HOTKEY_BLOCKED"
  | "SENSITIVE_TARGET_BLOCKED"
  | "FOREGROUND_NOT_AUTHORIZED"
  | "VIRTUAL_DISPLAY_DISABLED"
  | "INVALID_TARGET"
  | "PROTOCOL_ERROR"
  | "TOOL_CALL_FAILED";

export class ComputerUseError extends Schema.TaggedError<ComputerUseError>()("ComputerUseError", {
  code: Schema.Literals([
    "DRIVER_UNAVAILABLE",
    "HOTKEY_BLOCKED",
    "SENSITIVE_TARGET_BLOCKED",
    "FOREGROUND_NOT_AUTHORIZED",
    "VIRTUAL_DISPLAY_DISABLED",
    "INVALID_TARGET",
    "PROTOCOL_ERROR",
    "TOOL_CALL_FAILED",
  ]),
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface ComputerToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface ComputerToolListResponse {
  readonly available: boolean;
  readonly version: string | null;
  readonly virtualDisplayMode: ComputerUseVirtualDisplayMode;
  readonly workflow: string;
  readonly tools: ReadonlyArray<ComputerToolDescriptor>;
}

export interface ComputerCallContentBlock {
  readonly type: "text" | "image";
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

export interface ComputerCallResult {
  readonly tool: string;
  readonly isError: boolean;
  readonly content: ReadonlyArray<ComputerCallContentBlock>;
  readonly structuredContent?: unknown;
  readonly createdDisplayId?: number;
}

export interface ComputerMcpSession {
  readonly listTools: () => Promise<ReadonlyArray<ComputerToolDescriptor>>;
  readonly callTool: (
    tool: string,
    args: Readonly<Record<string, unknown>>,
    timeoutMs?: number,
  ) => Promise<ComputerCallResult>;
  readonly close: () => Promise<void>;
  readonly isAlive: () => boolean;
}

export interface ComputerUseRuntimeHooks {
  readonly detectBinary?: () => Effect.Effect<string | null>;
  readonly probeDriver?: (binaryPath: string) => Effect.Effect<ComputerUseDriverStatus>;
  readonly restartDaemon?: (binaryPath: string) => Effect.Effect<void>;
  readonly openSession?: (
    binaryPath: string,
  ) => Effect.Effect<ComputerMcpSession, ComputerUseError>;
  readonly removeDisplayFallback?: (binaryPath: string, displayId: number) => Effect.Effect<void>;
}

export class ComputerUseService extends Context.Service<
  ComputerUseService,
  {
    readonly status: Effect.Effect<ComputerUseDriverStatus>;
    readonly refreshStatus: Effect.Effect<ComputerUseDriverStatus>;
    readonly isAvailable: Effect.Effect<boolean>;
    readonly listTools: (input: {
      readonly threadId: ThreadId;
      readonly names?: ReadonlyArray<string> | undefined;
      readonly query?: string | undefined;
    }) => Effect.Effect<ComputerToolListResponse, ComputerUseError>;
    readonly callTool: (input: {
      readonly threadId: ThreadId;
      readonly tool: string;
      readonly arguments?: Readonly<Record<string, unknown>> | undefined;
      readonly allowForeground?: boolean | undefined;
    }) => Effect.Effect<ComputerCallResult, ComputerUseError>;
    readonly cleanupThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly cleanupAll: Effect.Effect<void>;
  }
>()("t3/computer/ComputerUseService") {}

const WINDOW_ACTION_TOOLS: ReadonlySet<string> = new Set([
  "click",
  "double_click",
  "right_click",
  "drag",
  "scroll",
  "type_text",
  "press_key",
  "hotkey",
  "move_cursor",
  "set_value",
  "invoke_menu",
]);

const FOREGROUND_ONLY_TOOLS: ReadonlySet<string> = new Set(["bring_to_front", "get_desktop_state"]);

const AUTO_VIRTUAL_DISPLAY_SKIP_TOOLS: ReadonlySet<string> = new Set([
  "agent_display",
  "list_apps",
  "list_windows",
  "check_permissions",
  "check_for_update",
  "get_config",
  "get_guide",
  "get_screen_size",
  "get_session",
  "list_sessions",
  "health_report",
  "start_session",
  "end_session",
]);

const KEY_ALIASES: Readonly<Record<string, string>> = {
  command: "cmd",
  cmd: "cmd",
  meta: "cmd",
  super: "super",
  win: "super",
  windows: "super",
  control: "ctrl",
  ctrl: "ctrl",
  option: "alt",
  opt: "alt",
  alt: "alt",
  shift: "shift",
  delete: "del",
  del: "del",
  forwarddelete: "del",
  power: "power",
  eject: "eject",
  sleep: "sleep",
  lock: "lock",
};

const BLOCKED_HOTKEY_SIGNATURES: ReadonlyArray<{
  readonly keys: ReadonlyArray<string>;
  readonly label: string;
}> = [
  { keys: ["cmd", "ctrl", "q"], label: "Lock Screen (Ctrl+Cmd+Q)" },
  { keys: ["cmd", "shift", "q"], label: "Log Out (Shift+Cmd+Q)" },
  { keys: ["alt", "cmd", "shift", "q"], label: "Force Log Out (Opt+Shift+Cmd+Q)" },
  { keys: ["ctrl", "shift", "eject"], label: "Put Displays to Sleep (Ctrl+Shift+Eject)" },
  { keys: ["ctrl", "shift", "power"], label: "Put Displays to Sleep (Ctrl+Shift+Power)" },
  { keys: ["alt", "cmd", "eject"], label: "Sleep (Opt+Cmd+Eject)" },
  { keys: ["alt", "cmd", "power"], label: "Sleep (Opt+Cmd+Power)" },
  { keys: ["cmd", "ctrl", "eject"], label: "Restart (Ctrl+Cmd+Eject)" },
  { keys: ["cmd", "ctrl", "power"], label: "Restart (Ctrl+Cmd+Power)" },
  { keys: ["alt", "cmd", "ctrl", "eject"], label: "Shut Down (Ctrl+Opt+Cmd+Eject)" },
  { keys: ["alt", "cmd", "ctrl", "power"], label: "Shut Down (Ctrl+Opt+Cmd+Power)" },
  { keys: ["ctrl", "alt", "del"], label: "System Security Screen (Ctrl+Alt+Del)" },
  { keys: ["ctrl", "alt", "l"], label: "Lock Screen (Ctrl+Alt+L)" },
  { keys: ["super", "l"], label: "Lock Screen (Super+L)" },
];

const SENSITIVE_APP_OR_BUNDLE_PATTERN =
  /\b(?:keychain\s*access|com\.apple\.keychainaccess|com\.apple\.securityagent|securityagent|1password|com\.1password|bitwarden|keepassxc?|lastpass|dashlane|touch\s*id|localauthentication|authdialog)\b/iu;

const SENSITIVE_FIELD_PATTERN =
  /\b(?:axsecuretextfield|secure\s*text\s*field|password|passcode|passphrase|pin\s*code|otp\s*code|2fa|two[- ]factor|credit\s*card|cvv|secret\s*key|recovery\s*key|sudo\s*password)\b/iu;

const CONTRACT_DRIFT_PATTERN =
  /contract version\b.*?\bdoes not match sdk|contract_version_mismatch/iu;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizeKeyToken(token: string): string {
  const cleaned = token
    .trim()
    .toLowerCase()
    .replaceAll(/[\s_-]+/g, "");
  return KEY_ALIASES[cleaned] ?? cleaned;
}

function extractHotkeyTokens(tool: string, args: Readonly<Record<string, unknown>>): Array<string> {
  const tokens: Array<string> = [];
  const rawKeys = args.keys;
  if (Array.isArray(rawKeys)) {
    for (const item of rawKeys) {
      if (typeof item === "string" && item.trim() !== "") tokens.push(item);
    }
  } else if (typeof rawKeys === "string" && rawKeys.trim() !== "") {
    tokens.push(...rawKeys.split("+"));
  }
  if (tool === "press_key" || tool === "hotkey") {
    const key = typeof args.key === "string" ? args.key : undefined;
    const modifiers = args.modifiers;
    if (Array.isArray(modifiers)) {
      for (const mod of modifiers) {
        if (typeof mod === "string" && mod.trim() !== "") tokens.push(mod);
      }
    }
    if (key && key.trim() !== "") {
      tokens.push(...key.split("+"));
    }
  }
  return Array.from(new Set(tokens.map(normalizeKeyToken).filter(Boolean))).sort();
}

function matchBlockedHotkey(
  tool: string,
  args: Readonly<Record<string, unknown>>,
): string | undefined {
  if (tool !== "hotkey" && tool !== "press_key") return undefined;
  const normalized = extractHotkeyTokens(tool, args);
  if (normalized.length === 0) return undefined;
  if (normalized.includes("sleep") || normalized.includes("lock")) {
    return normalized.join("+");
  }
  for (const blocked of BLOCKED_HOTKEY_SIGNATURES) {
    const expected = [...blocked.keys].sort();
    if (
      normalized.length === expected.length &&
      expected.every((key, index) => normalized[index] === key)
    ) {
      return blocked.label;
    }
  }
  return undefined;
}

function collectSensitiveStrings(value: unknown, keyPath = "", depth = 0): Array<string> {
  if (depth > 5 || value === null || value === undefined) return [];
  if (typeof value === "string") {
    // Do not reject arbitrary user-visible document text unless the key names a target/app/role/selector.
    if (
      keyPath === "" ||
      /(?:bundle|app|window|title|role|subrole|label|name|selector|target|field|id|process|url)/iu.test(
        keyPath,
      )
    ) {
      return [value];
    }
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectSensitiveStrings(item, keyPath, depth + 1));
  }
  const record = asRecord(value);
  if (!record) return [];
  return Object.entries(record).flatMap(([key, entry]) =>
    collectSensitiveStrings(entry, keyPath ? `${keyPath}.${key}` : key, depth + 1),
  );
}

function matchSensitiveTarget(args: Readonly<Record<string, unknown>>): string | undefined {
  for (const candidate of collectSensitiveStrings(args)) {
    if (SENSITIVE_APP_OR_BUNDLE_PATTERN.test(candidate)) {
      return `sensitive security/credential application (${candidate.slice(0, 80)})`;
    }
    if (SENSITIVE_FIELD_PATTERN.test(candidate)) {
      return `password or sensitive input target (${candidate.slice(0, 80)})`;
    }
  }
  return undefined;
}

function requestsForeground(tool: string, args: Readonly<Record<string, unknown>>): boolean {
  if (FOREGROUND_ONLY_TOOLS.has(tool)) return true;
  if (args.delivery_mode === "foreground") return true;
  if (args.scope === "desktop") return true;
  const target = asRecord(args.target);
  if (target?.kind === "desktop") return true;
  return false;
}

export function isContractVersionDrift(text: string): boolean {
  return CONTRACT_DRIFT_PATTERN.test(text);
}

export function parseCuaVersion(stdout: string): string | null {
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(stdout.trim());
  return match?.[1] ?? null;
}

export interface ParsedPermissionsStatus {
  readonly daemonRunning: boolean;
  readonly accessibility: boolean | null;
  readonly screenRecording: boolean | null;
}

export function parseCuaPermissionsJson(stdout: string): ParsedPermissionsStatus | null {
  try {
    const parsed = asRecord(JSON.parse(stdout));
    if (!parsed) return null;
    return {
      daemonRunning: parsed.daemon_running === true,
      accessibility: typeof parsed.accessibility === "boolean" ? parsed.accessibility : null,
      screenRecording:
        typeof parsed.screen_recording === "boolean" ? parsed.screen_recording : null,
    };
  } catch {
    return null;
  }
}

export function extractDisplayIdFromResult(result: ComputerCallResult): number | undefined {
  const fromStructured = asRecord(result.structuredContent);
  if (
    typeof fromStructured?.display_id === "number" &&
    Number.isInteger(fromStructured.display_id)
  ) {
    return fromStructured.display_id;
  }
  const nestedDisplay = asRecord(fromStructured?.display);
  if (typeof nestedDisplay?.display_id === "number" && Number.isInteger(nestedDisplay.display_id)) {
    return nestedDisplay.display_id;
  }
  for (const block of result.content) {
    if (block.type !== "text" || !block.text) continue;
    try {
      const parsed = asRecord(JSON.parse(block.text));
      if (typeof parsed?.display_id === "number" && Number.isInteger(parsed.display_id)) {
        return parsed.display_id;
      }
      const nested = asRecord(parsed?.display);
      if (typeof nested?.display_id === "number" && Number.isInteger(nested.display_id)) {
        return nested.display_id;
      }
    } catch {
      const match = /"display_id"\s*:\s*(\d+)/.exec(block.text);
      if (match?.[1]) {
        const id = Number.parseInt(match[1], 10);
        if (Number.isInteger(id)) return id;
      }
    }
  }
  return undefined;
}

export function validateAndPrepareComputerCall(input: {
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly allowForeground: boolean;
  readonly virtualDisplayMode: ComputerUseVirtualDisplayMode;
}):
  | { readonly ok: true; readonly preparedArgs: Record<string, unknown> }
  | { readonly ok: false; readonly error: ComputerUseError } {
  const { tool, allowForeground, virtualDisplayMode } = input;
  const args: Record<string, unknown> = { ...input.arguments };

  if (tool === "kill_app") {
    const pid = args.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) {
      return {
        ok: false,
        error: new ComputerUseError({
          code: "INVALID_TARGET",
          reason: "kill_app requires a non-system process pid (> 1).",
        }),
      };
    }
  }

  if (tool === "agent_display" && args.action === "create" && virtualDisplayMode === "off") {
    return {
      ok: false,
      error: new ComputerUseError({
        code: "VIRTUAL_DISPLAY_DISABLED",
        reason:
          "Virtual displays are disabled in Settings > Computer Use. Use background no-focus mode on existing windows, or ask the user to enable on-demand virtual displays.",
      }),
    };
  }

  const blockedHotkey = matchBlockedHotkey(tool, args);
  if (blockedHotkey !== undefined) {
    return {
      ok: false,
      error: new ComputerUseError({
        code: "HOTKEY_BLOCKED",
        reason: `Blocked dangerous system hotkey: ${blockedHotkey}.`,
      }),
    };
  }

  const sensitiveTarget = matchSensitiveTarget(args);
  if (sensitiveTarget !== undefined) {
    return {
      ok: false,
      error: new ComputerUseError({
        code: "SENSITIVE_TARGET_BLOCKED",
        reason: `Refused computer-use action against ${sensitiveTarget}. Ask the user to complete credential or security prompts directly.`,
      }),
    };
  }

  if (!allowForeground && requestsForeground(tool, args)) {
    return {
      ok: false,
      error: new ComputerUseError({
        code: "FOREGROUND_NOT_AUTHORIZED",
        reason:
          "Foreground or desktop-wide control steals user focus and is blocked by default. Stay in background delivery_mode, or ask the user for explicit approval before setting allowForeground: true.",
      }),
    };
  }

  if (tool === "run_steps" && Array.isArray(args.steps)) {
    const preparedSteps: Array<unknown> = [];
    for (const rawStep of args.steps) {
      const step = asRecord(rawStep);
      if (!step) {
        preparedSteps.push(rawStep);
        continue;
      }
      const stepTool =
        typeof step.tool === "string"
          ? step.tool
          : typeof step.name === "string"
            ? step.name
            : typeof step.action === "string"
              ? step.action
              : "";
      const stepArgs = asRecord(step.args ?? step.arguments) ?? step;
      const checked = validateAndPrepareComputerCall({
        tool: stepTool,
        arguments: stepArgs,
        allowForeground,
        virtualDisplayMode,
      });
      if (!checked.ok) return checked;
      if (asRecord(step.args)) {
        preparedSteps.push({ ...step, args: checked.preparedArgs });
      } else if (asRecord(step.arguments)) {
        preparedSteps.push({ ...step, arguments: checked.preparedArgs });
      } else {
        preparedSteps.push(checked.preparedArgs);
      }
    }
    args.steps = preparedSteps;
    return { ok: true, preparedArgs: args };
  }

  if (!allowForeground && WINDOW_ACTION_TOOLS.has(tool) && args.delivery_mode === undefined) {
    args.delivery_mode = "background";
  }

  return { ok: true, preparedArgs: args };
}

function normalizeMcpCallResult(tool: string, raw: unknown): ComputerCallResult {
  const record = asRecord(raw) ?? {};
  const isError = record.isError === true;
  const rawContent = Array.isArray(record.content) ? record.content : [];
  const content: Array<ComputerCallContentBlock> = [];
  for (const item of rawContent) {
    const block = asRecord(item);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") {
      content.push({ type: "text", text: block.text });
    } else if (
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string"
    ) {
      content.push({ type: "image", data: block.data, mimeType: block.mimeType });
    }
  }
  return {
    tool,
    isError,
    content,
    ...(record.structuredContent === undefined
      ? {}
      : { structuredContent: record.structuredContent }),
  };
}

function callResultErrorText(result: ComputerCallResult): string {
  return result.content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text!)
    .join("\n");
}

function createStdioMcpSession(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
): Promise<ComputerMcpSession> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(binaryPath, ["mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    let alive = true;
    let nextId = 1;
    let stdoutBuffer = "";
    let stderrTail = "";
    let cachedTools: ReadonlyArray<ComputerToolDescriptor> | undefined;

    const pending = new Map<
      number,
      {
        readonly resolve: (value: unknown) => void;
        readonly reject: (error: Error) => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }
    >();

    const failAll = (reason: string) => {
      alive = false;
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      pending.clear();
    };

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-MAX_STDIO_STDERR_CHARS);
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newlineIndex = stdoutBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = stdoutBuffer.slice(0, newlineIndex).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        newlineIndex = stdoutBuffer.indexOf("\n");
        if (line === "") continue;
        try {
          const message = asRecord(JSON.parse(line));
          const id = typeof message?.id === "number" ? message.id : undefined;
          if (id === undefined) continue;
          const waiter = pending.get(id);
          if (!waiter) continue;
          pending.delete(id);
          clearTimeout(waiter.timer);
          const errorObj = asRecord(message?.error);
          if (errorObj) {
            const errorMessage =
              typeof errorObj.message === "string" ? errorObj.message : JSON.stringify(errorObj);
            waiter.reject(new Error(errorMessage));
          } else {
            waiter.resolve(message?.result);
          }
        } catch {
          // Ignore non-JSON diagnostic lines on stdout if any.
        }
      }
    });

    child.on("error", (error) => {
      failAll(`cua-driver mcp failed: ${error.message}`);
    });

    child.on("exit", (code, signal) => {
      const detail = stderrTail.trim();
      failAll(
        `cua-driver mcp exited (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}`,
      );
    });

    const sendRequest = (
      method: string,
      params: Record<string, unknown>,
      timeoutMs = TOOL_CALL_TIMEOUT_MS,
    ): Promise<unknown> => {
      if (!alive || !child.stdin.writable) {
        return Promise.reject(
          new Error(
            `cua-driver mcp session is closed.${stderrTail ? ` ${stderrTail.trim()}` : ""}`,
          ),
        );
      }
      const id = nextId++;
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`cua-driver mcp request '${method}' timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        pending.set(id, { resolve: res, reject: rej, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    };

    const sendNotification = (method: string, params: Record<string, unknown>) => {
      if (!alive || !child.stdin.writable) return;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    };

    const close = async () => {
      if (!alive) return;
      alive = false;
      try {
        child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      await new Promise<void>((done) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already gone.
          }
          done();
        }, 1_500);
        child.once("exit", () => {
          clearTimeout(timer);
          done();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          done();
        }
      });
    };

    const session: ComputerMcpSession = {
      listTools: async () => {
        if (cachedTools !== undefined) return cachedTools;
        const result = asRecord(await sendRequest("tools/list", {}, 10_000));
        const rawTools = Array.isArray(result?.tools) ? result.tools : [];
        cachedTools = rawTools.flatMap((entry) => {
          const item = asRecord(entry);
          if (typeof item?.name !== "string") return [];
          return [
            {
              name: item.name,
              description: typeof item.description === "string" ? item.description : "",
              inputSchema: item.inputSchema,
            },
          ];
        });
        return cachedTools;
      },
      callTool: async (tool, args, timeoutMs = TOOL_CALL_TIMEOUT_MS) => {
        const result = await sendRequest("tools/call", { name: tool, arguments: args }, timeoutMs);
        return normalizeMcpCallResult(tool, result);
      },
      close,
      isAlive: () => alive,
    };

    sendRequest(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "snow-code", version: "1.0.0" },
      },
      10_000,
    )
      .then(() => {
        sendNotification("notifications/initialized", {});
        resolve(session);
      })
      .catch((error: unknown) => {
        void close();
        const message = error instanceof Error ? error.message : String(error);
        const detail = stderrTail.trim();
        reject(new Error(detail && !message.includes(detail) ? `${message}: ${detail}` : message));
      });
  });
}

interface ManagedThreadSession {
  readonly binaryPath: string;
  readonly session: ComputerMcpSession;
  readonly createdDisplayIds: Set<number>;
}

const unavailableStatus = (nowIso: IsoDateTime, error?: string): ComputerUseDriverStatus => ({
  available: false,
  binaryPath: null,
  version: null,
  daemonRunning: false,
  accessibility: null,
  screenRecording: null,
  checkedAt: nowIso,
  ...(error === undefined ? {} : { error }),
});

export const makeWithHooks = Effect.fn("ComputerUseService.makeWithHooks")(function* (
  hooks: ComputerUseRuntimeHooks = {},
) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

  const nowIso = DateTime.now.pipe(Effect.map((now) => IsoDateTime.make(DateTime.formatIso(now))));

  const defaultDetectBinary = Effect.fn("ComputerUseService.detectBinary")(function* () {
    const candidates: Array<string> = [];
    const envPath = hostEnv.CUA_DRIVER_PATH?.trim();
    if (envPath) candidates.push(envPath);
    if (platform === "darwin") {
      candidates.push(MACOS_CUA_BINARY_PATH);
    }
    const exeName = platform === "win32" ? "cua-driver.exe" : "cua-driver";
    const pathEntries = (hostEnv.PATH ?? hostEnv.Path ?? "")
      .split(platform === "win32" ? ";" : ":")
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (const dir of pathEntries) {
      candidates.push(path.join(dir, exeName));
    }
    if (platform !== "win32" && homeDir) {
      candidates.push(path.join(homeDir, ".local", "bin", exeName));
    }
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
      if (exists) return candidate;
    }
    return null;
  });

  const defaultProbeDriver = Effect.fn("ComputerUseService.probeDriver")(function* (
    binaryPath: string,
  ) {
    const checkedAt = yield* nowIso;
    const versionRes = yield* processRunner
      .run({
        command: binaryPath,
        args: ["--version"],
        env: hostEnv,
        timeout: PROBE_TIMEOUT,
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.option);
    const version =
      Option.isSome(versionRes) && versionRes.value.code === 0
        ? parseCuaVersion(versionRes.value.stdout)
        : null;

    const permsRes = yield* processRunner
      .run({
        command: binaryPath,
        args: ["permissions", "status", "--json"],
        env: hostEnv,
        timeout: PROBE_TIMEOUT,
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.option);
    const perms =
      Option.isSome(permsRes) && permsRes.value.stdout.trim() !== ""
        ? parseCuaPermissionsJson(permsRes.value.stdout)
        : null;

    return {
      available: true,
      binaryPath,
      version,
      daemonRunning: perms?.daemonRunning ?? false,
      accessibility: perms?.accessibility ?? null,
      screenRecording: perms?.screenRecording ?? null,
      checkedAt,
    } satisfies ComputerUseDriverStatus;
  });

  const defaultRestartDaemon = Effect.fn("ComputerUseService.restartDaemon")(function* (
    binaryPath: string,
  ) {
    yield* processRunner
      .run({
        command: binaryPath,
        args: ["stop"],
        env: hostEnv,
        timeout: PROBE_TIMEOUT,
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.ignore);

    if (platform === "darwin") {
      const hasAppBundle = yield* fileSystem
        .exists(MACOS_CUA_APP_PATH)
        .pipe(Effect.orElseSucceed(() => false));
      if (hasAppBundle) {
        // Launch via LaunchServices (-n -g) so macOS keeps TCC attribution on com.trycua.driver without stealing focus.
        yield* processRunner
          .run({
            command: "/usr/bin/open",
            args: ["-n", "-g", "-a", "CuaDriver", "--args", "serve", "--no-permissions-gate"],
            env: hostEnv,
            timeout: PROBE_TIMEOUT,
            timeoutBehavior: "timedOutResult",
          })
          .pipe(Effect.ignore);
      }
      for (let attempt = 0; attempt < DAEMON_READY_ATTEMPTS; attempt += 1) {
        yield* Effect.sleep(DAEMON_READY_DELAY);
        const probe = yield* defaultProbeDriver(binaryPath).pipe(Effect.option);
        if (Option.isSome(probe) && probe.value.daemonRunning) break;
      }
    }
  });

  const defaultOpenSession = Effect.fn("ComputerUseService.openSession")(function* (
    binaryPath: string,
  ) {
    return yield* Effect.tryPromise({
      try: () => createStdioMcpSession(binaryPath, hostEnv),
      catch: (cause) =>
        new ComputerUseError({
          code: "PROTOCOL_ERROR",
          reason: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  });

  const defaultRemoveDisplayFallback = Effect.fn("ComputerUseService.removeDisplayFallback")(
    function* (binaryPath: string, displayId: number) {
      yield* processRunner
        .run({
          command: binaryPath,
          args: ["agent_display", `{"action":"remove","display_id":${displayId}}`],
          env: hostEnv,
          timeout: PROBE_TIMEOUT,
          timeoutBehavior: "timedOutResult",
        })
        .pipe(Effect.ignore);
    },
  );

  const detectBinary = hooks.detectBinary ?? defaultDetectBinary;
  const probeDriver = hooks.probeDriver ?? defaultProbeDriver;
  const restartDaemon = hooks.restartDaemon ?? defaultRestartDaemon;
  const openSession = hooks.openSession ?? defaultOpenSession;
  const removeDisplayFallback = hooks.removeDisplayFallback ?? defaultRemoveDisplayFallback;

  const statusCache = yield* Ref.make<{
    readonly status: ComputerUseDriverStatus;
    readonly cachedAtMs: number;
  } | null>(null);
  const threadSessions = new Map<ThreadId, ManagedThreadSession>();
  const threadLock = yield* KeyedLock.make<ThreadId>();

  const refreshStatus: ComputerUseService["Service"]["refreshStatus"] = Effect.gen(function* () {
    const binaryPath = yield* detectBinary().pipe(Effect.orElseSucceed(() => null));
    const status =
      binaryPath === null ? unavailableStatus(yield* nowIso) : yield* probeDriver(binaryPath);
    const nowMs = yield* Clock.currentTimeMillis;
    yield* Ref.set(statusCache, { status, cachedAtMs: nowMs });
    return status;
  }).pipe(Effect.withSpan("ComputerUseService.refreshStatus"));

  const status: ComputerUseService["Service"]["status"] = Effect.gen(function* () {
    const cached = yield* Ref.get(statusCache);
    const nowMs = yield* Clock.currentTimeMillis;
    if (cached !== null && nowMs - cached.cachedAtMs < STATUS_CACHE_TTL_MS) {
      return cached.status;
    }
    return yield* refreshStatus;
  }).pipe(Effect.withSpan("ComputerUseService.status"));

  const isAvailable: ComputerUseService["Service"]["isAvailable"] = status.pipe(
    Effect.map((current) => current.available),
  );

  const readVirtualDisplayMode = Effect.gen(function* () {
    if (Option.isNone(serverSettings)) return DEFAULT_COMPUTER_USE_VIRTUAL_DISPLAY_MODE;
    return yield* serverSettings.value.getSettings.pipe(
      Effect.map((settings) => settings.computerUseVirtualDisplayMode),
      Effect.orElseSucceed(() => DEFAULT_COMPUTER_USE_VIRTUAL_DISPLAY_MODE),
    );
  });

  const destroySession = Effect.fn("ComputerUseService.destroySession")(function* (
    threadId: ThreadId,
    entry: ManagedThreadSession,
  ) {
    const displayIds = Array.from(entry.createdDisplayIds);
    entry.createdDisplayIds.clear();
    for (const displayId of displayIds) {
      let removed = false;
      if (entry.session.isAlive()) {
        const attempt = yield* Effect.tryPromise({
          try: () =>
            entry.session.callTool(
              "agent_display",
              { action: "remove", display_id: displayId },
              5_000,
            ),
          catch: () => undefined,
        }).pipe(Effect.option);
        removed = Option.isSome(attempt) && !attempt.value.isError;
      }
      if (!removed) {
        yield* removeDisplayFallback(entry.binaryPath, displayId);
      }
    }
    yield* Effect.tryPromise({
      try: () => entry.session.close(),
      catch: () => undefined,
    }).pipe(Effect.ignore);
    if (threadSessions.get(threadId) === entry) {
      threadSessions.delete(threadId);
    }
  });

  const ensureThreadSession = Effect.fn("ComputerUseService.ensureThreadSession")(function* (
    threadId: ThreadId,
  ) {
    const existing = threadSessions.get(threadId);
    if (existing && existing.session.isAlive()) {
      return existing;
    }
    if (existing) {
      yield* destroySession(threadId, existing);
    }
    const currentStatus = yield* status;
    if (!currentStatus.available || currentStatus.binaryPath === null) {
      return yield* new ComputerUseError({
        code: "DRIVER_UNAVAILABLE",
        reason:
          "Local cua-driver is not installed or unavailable on this machine. Install CuaDriver.app or add cua-driver to PATH.",
      });
    }
    const binaryPath = currentStatus.binaryPath;
    const openOnce = openSession(binaryPath);
    const session = yield* openOnce.pipe(
      Effect.catchIf(
        (error) => isContractVersionDrift(error.message),
        () =>
          Effect.logWarning("cua-driver contract version drift detected; restarting daemon", {
            threadId,
          }).pipe(
            Effect.andThen(restartDaemon(binaryPath)),
            Effect.andThen(openSession(binaryPath)),
          ),
      ),
    );
    const managed: ManagedThreadSession = {
      binaryPath,
      session,
      createdDisplayIds: new Set<number>(),
    };
    threadSessions.set(threadId, managed);
    return managed;
  });

  const withDriftRecovery = Effect.fn("ComputerUseService.withDriftRecovery")(function* <A>(
    threadId: ThreadId,
    run: (entry: ManagedThreadSession) => Effect.Effect<A, ComputerUseError>,
    detectResultDrift?: (value: A) => boolean,
  ) {
    const firstEntry = yield* ensureThreadSession(threadId);
    const firstAttempt = yield* Effect.result(run(firstEntry));
    const needsRestart =
      firstAttempt._tag === "Failure"
        ? isContractVersionDrift(firstAttempt.failure.message)
        : detectResultDrift?.(firstAttempt.success) === true;

    if (!needsRestart) {
      return firstAttempt._tag === "Success" ? firstAttempt.success : yield* firstAttempt.failure;
    }

    yield* Effect.logWarning(
      "cua-driver contract version drift detected on call; restarting daemon",
      {
        threadId,
      },
    );
    const binaryPath = firstEntry.binaryPath;
    yield* destroySession(threadId, firstEntry);
    yield* restartDaemon(binaryPath);
    const recoveredEntry = yield* ensureThreadSession(threadId);
    return yield* run(recoveredEntry);
  });

  const listTools: ComputerUseService["Service"]["listTools"] = Effect.fn(
    "ComputerUseService.listTools",
  )(function* (input) {
    const currentStatus = yield* status;
    const virtualDisplayMode = yield* readVirtualDisplayMode;
    if (!currentStatus.available) {
      return {
        available: false,
        version: null,
        virtualDisplayMode,
        workflow: COMPUTER_USE_WORKFLOW_SUMMARY,
        tools: [],
      };
    }

    const allTools = yield* threadLock.withLock(
      input.threadId,
      withDriftRecovery(input.threadId, (entry) =>
        Effect.tryPromise({
          try: () => entry.session.listTools(),
          catch: (cause) =>
            new ComputerUseError({
              code: "PROTOCOL_ERROR",
              reason: cause instanceof Error ? cause.message : String(cause),
            }),
        }),
      ),
    );

    const requestedNames =
      input.names && input.names.length > 0
        ? new Set(input.names.map((name) => name.trim()).filter(Boolean))
        : undefined;
    const queryTerms = input.query
      ?.trim()
      .toLowerCase()
      .split(/[^a-z0-9_]+/u)
      .filter(Boolean);

    const filtered = allTools.filter((tool) => {
      if (requestedNames !== undefined) return requestedNames.has(tool.name);
      if (queryTerms && queryTerms.length > 0) {
        const haystack = `${tool.name} ${tool.description}`.toLowerCase();
        return queryTerms.every((term) => haystack.includes(term));
      }
      return true;
    });

    const includeSchema = requestedNames !== undefined;
    return {
      available: true,
      version: currentStatus.version,
      virtualDisplayMode,
      workflow: COMPUTER_USE_WORKFLOW_SUMMARY,
      tools: filtered.map((tool) =>
        includeSchema
          ? tool
          : {
              name: tool.name,
              description: tool.description,
            },
      ),
    };
  });

  const callTool: ComputerUseService["Service"]["callTool"] = Effect.fn(
    "ComputerUseService.callTool",
  )(function* (input) {
    const virtualDisplayMode = yield* readVirtualDisplayMode;
    const checked = validateAndPrepareComputerCall({
      tool: input.tool,
      arguments: input.arguments ?? {},
      allowForeground: input.allowForeground === true,
      virtualDisplayMode,
    });
    if (!checked.ok) return yield* checked.error;
    const preparedArgs = checked.preparedArgs;

    return yield* threadLock.withLock(
      input.threadId,
      withDriftRecovery(
        input.threadId,
        (entry) =>
          Effect.gen(function* () {
            let autoCreatedDisplayId: number | undefined;
            if (
              virtualDisplayMode === "always" &&
              entry.createdDisplayIds.size === 0 &&
              !AUTO_VIRTUAL_DISPLAY_SKIP_TOOLS.has(input.tool)
            ) {
              const displayResult = yield* Effect.tryPromise({
                try: () => entry.session.callTool("agent_display", { action: "create" }),
                catch: (cause) =>
                  new ComputerUseError({
                    code: "TOOL_CALL_FAILED",
                    reason: cause instanceof Error ? cause.message : String(cause),
                  }),
              });
              if (!displayResult.isError) {
                const createdId = extractDisplayIdFromResult(displayResult);
                if (createdId !== undefined) {
                  entry.createdDisplayIds.add(createdId);
                  autoCreatedDisplayId = createdId;
                }
              }
            }

            const result = yield* Effect.tryPromise({
              try: () => entry.session.callTool(input.tool, preparedArgs),
              catch: (cause) =>
                new ComputerUseError({
                  code: "TOOL_CALL_FAILED",
                  reason: cause instanceof Error ? cause.message : String(cause),
                }),
            });

            if (input.tool === "agent_display" && !result.isError) {
              if (preparedArgs.action === "create") {
                const createdId = extractDisplayIdFromResult(result);
                if (createdId !== undefined) {
                  entry.createdDisplayIds.add(createdId);
                  return { ...result, createdDisplayId: createdId };
                }
              } else if (
                preparedArgs.action === "remove" &&
                typeof preparedArgs.display_id === "number"
              ) {
                entry.createdDisplayIds.delete(preparedArgs.display_id);
              }
            }

            return autoCreatedDisplayId === undefined
              ? result
              : { ...result, createdDisplayId: autoCreatedDisplayId };
          }),
        (result) => result.isError && isContractVersionDrift(callResultErrorText(result)),
      ),
    );
  });

  const cleanupThread: ComputerUseService["Service"]["cleanupThread"] = Effect.fn(
    "ComputerUseService.cleanupThread",
  )(function* (threadId) {
    yield* threadLock.withLock(
      threadId,
      Effect.gen(function* () {
        const entry = threadSessions.get(threadId);
        if (!entry) return;
        yield* destroySession(threadId, entry);
      }),
    );
  });

  const cleanupAll: ComputerUseService["Service"]["cleanupAll"] = Effect.gen(function* () {
    const threadIds = Array.from(threadSessions.keys());
    yield* Effect.forEach(threadIds, (threadId) => cleanupThread(threadId), {
      concurrency: 4,
      discard: true,
    });
  }).pipe(Effect.withSpan("ComputerUseService.cleanupAll"));

  yield* Effect.addFinalizer(() => cleanupAll);

  return ComputerUseService.of({
    status,
    refreshStatus,
    isAvailable,
    listTools,
    callTool,
    cleanupThread,
    cleanupAll,
  });
});

export const layer = Layer.effect(ComputerUseService, makeWithHooks());
