import type {
  EnvironmentId,
  ProviderInstanceId,
  ResolvedMcpServer,
  ThreadId,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. `"deferred"` lists a core set plus
 * `tool_search` (for clients that reload on `notifications/tools/list_changed`); `"deferred-proxy"`
 * keeps a fixed core set plus `tool_search` (with schemas) and `tool_call` (for clients that
 * freeze their toolbox per turn).
 */
export const MCP_TOOL_EXPOSURE_HEADER = "t3-tool-exposure";
/** Sent on Codex's direct-only MCP registration so `tools/list` returns only its direct pair. */
export const MCP_DIRECT_TOOLS_HEADER = "t3-direct-tools";
export const CODEX_DIRECT_ONLY_T3_TOOLS = ["t3_thread_wait", "delegate_task"] as const;
export const CODEX_DIRECT_ONLY_T3_TOOL_SET: ReadonlySet<string> = new Set(
  CODEX_DIRECT_ONLY_T3_TOOLS,
);

export type McpToolExposureMode = "deferred" | "deferred-proxy";

export function parseMcpToolExposureMode(
  value: string | undefined,
): McpToolExposureMode | undefined {
  const trimmed = value?.trim();
  return trimmed === "deferred" || trimmed === "deferred-proxy" ? trimmed : undefined;
}

/**
 * The user's tools for one thread, resolved from settings and the thread's overrides when the
 * session is prepared. Adapters add the servers next to `t3-code` and hide
 * the skills where their provider can.
 */
export interface McpProviderSessionTools {
  /** Enabled servers with secrets materialized, sorted by name. */
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Skill names hidden from the agent, sorted. */
  readonly disabledSkills: ReadonlyArray<string>;
  /** The thread's bot's rules; absent on a thread without a bot. */
  readonly bot?: BotSessionTools;
  /** Servers of the agent's own config the session skips, sorted; absent means none. */
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
  /**
   * Changes whenever any field above does, without exposing a
   * secret. Adapters compare it to decide when a live process is stale.
   */
  readonly fingerprint: string;
}

/**
 * Tools are named as Claude Code names them (`Bash`, `Edit`, `mcp__server__tool`). A bot's
 * `allow` never appears here: it only follows the thread's runtime mode, so it adds no rule.
 */
export interface BotSessionTools {
  /** Folders laid out as a Claude plugin, `skills/<name>/SKILL.md`: the bot's own skills. */
  readonly skillPluginDirectories: ReadonlyArray<string>;
  readonly toolRules: Readonly<Record<string, BotToolRule>>;
  /** Set in the bot's allowlist mode: the only built-in tools its agent gets. */
  readonly builtinToolAllow?: ReadonlyArray<string>;
}

export type BotToolRule = "ask" | "deny";

/** The Claude Code tools a provider-neutral approval kind stands for. */
const TOOL_NAMES_BY_REQUEST_KIND: Readonly<Record<string, ReadonlyArray<string>>> = {
  command: ["Bash"],
  "file-change": ["Edit", "Write", "NotebookEdit"],
  "file-read": ["Read"],
};

/**
 * The strictest bot rule for a tool call, named natively or by approval kind. A built-in tool
 * outside an allowlist is denied; MCP tools (`mcp__`) are limited by server instead.
 */
export function botToolRuleFor(
  bot: BotSessionTools | undefined,
  tool: { readonly name?: string; readonly requestKind?: string },
): BotToolRule | undefined {
  if (bot === undefined) return undefined;
  const names = [
    ...(tool.name === undefined ? [] : [tool.name]),
    ...(tool.requestKind === undefined ? [] : (TOOL_NAMES_BY_REQUEST_KIND[tool.requestKind] ?? [])),
  ];
  if (names.length === 0) return undefined;
  const rules = names.map((name) => bot.toolRules[name]);
  if (rules.includes("deny")) return "deny";
  const allowed = bot.builtinToolAllow;
  const builtin = names.filter((name) => !name.startsWith("mcp__"));
  if (allowed !== undefined && builtin.length > 0 && !builtin.some((n) => allowed.includes(n))) {
    return "deny";
  }
  return rules.includes("ask") ? "ask" : undefined;
}

export const botToolDeniedMessage = (toolName: string): string =>
  `This bot's tool permissions forbid ${toolName}; the call did not run. Do not retry it with another tool. Continue without it, or tell the user what you needed it for.`;

export const EMPTY_MCP_PROVIDER_SESSION_TOOLS: McpProviderSessionTools = {
  servers: [],
  disabledSkills: [],
  fingerprint: "",
};

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly capabilities?: ReadonlySet<string>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** True while a delegated task this thread started will wake it with its result. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /** The user's servers and skill switches; absent means none. */
  readonly tools?: McpProviderSessionTools;
  /**
   * Labs MCP gateway: whether T3 must sign this routed server in again before it can serve it.
   * Its failed startup then gets a Sign in card, which a plain gateway refusal never shows.
   */
  readonly gatewaySignInRequired?: (server: string) => Effect.Effect<boolean>;
}

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpProviderSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}
