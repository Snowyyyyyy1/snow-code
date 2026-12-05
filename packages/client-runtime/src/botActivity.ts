import type { OrchestrationV2TurnItem, OrchestrationV2TurnItemStatus } from "@t3tools/contracts";

import { type EnvironmentThreadShell, threadRuntimeIsActive } from "./state/models.ts";

/** What a bot is doing, as its avatar shows it. */
export type BotActivity =
  | "idle"
  | "thinking"
  | "working"
  | "searching"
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

const TOOL_ACTIVITY: Readonly<Record<string, BotActivity>> = {
  recall: "recalling",
  memory_search: "recalling",
  memory_read: "recalling",
  memory_list: "recalling",
  memory_write: "remembering",
  memory_delete: "remembering",
  bot_consult: "consulting",
  bot_handoff: "handingOff",
};

const WORK_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "file_change",
  "dynamic_tool",
  "web_search",
  "file_search",
  "subagent",
]);

// Providers name MCP tools `mcp__server__tool`, `server.tool` or `server/tool`.
const bareToolName = (toolName: string) => toolName.split(/__|[./:]/).at(-1) ?? toolName;

export interface BotLiveItem {
  readonly type: OrchestrationV2TurnItem["type"];
  readonly status: OrchestrationV2TurnItemStatus;
  readonly toolName?: string | null;
}

/**
 * The activity of the newest running work item, or null when none runs. Pass the active run's
 * items, oldest first; a whole thread's history makes every call scan it.
 */
export function botLiveItemActivity(items: ReadonlyArray<BotLiveItem>): BotActivity | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.status !== "running" || !WORK_ITEM_TYPES.has(item.type)) continue;
    if (item.type === "web_search" || item.type === "file_search") return "searching";
    if (item.type === "dynamic_tool" && item.toolName) {
      return TOOL_ACTIVITY[bareToolName(item.toolName)] ?? "working";
    }
    return "working";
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
