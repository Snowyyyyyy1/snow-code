import {
  BOT_GROUP_MAX_MEMBERS,
  BOT_GROUP_MIN_MEMBERS,
  type Bot,
  type BotAvatar,
  type BotGroup,
  type BotId,
  type BotCreateInput,
  BotMemoryEntry,
  type BotMemoryKey,
  type BotMemoryType,
  type BotToolPermission,
  type BotUpdateInput,
  type EnvironmentId,
  type ModelSelection,
  type RunId,
  type ScheduledTask,
  type ThreadId,
  botGroupIdFromThreadTags,
  botIdFromThreadTags,
  botMemoryMaintenanceTaskKind,
  botRunsHere,
  migrateBotAvatar,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { EnvironmentConnectionPhase } from "./connection/presentation.ts";
import { type EnvironmentThreadShell, threadRuntimeIsActive } from "./state/models.ts";

/** The primary bot first, then by name. */
export function sortBots(bots: ReadonlyArray<Bot>): ReadonlyArray<Bot> {
  return [...bots].sort(
    (left, right) =>
      Number(right.primary) - Number(left.primary) ||
      left.displayName.localeCompare(right.displayName),
  );
}

/**
 * Whether lists and pickers show the bot. A bot that moved to another computer leaves a
 * read-only copy behind, left out so each bot shows once. A bot still moving stays in: until
 * the move settles it is this computer's, and the user may keep it here.
 */
const botListed = (bot: Pick<Bot, "home">): boolean => bot.home?.state !== "moved";

/** The bots their environment lists, sorted. */
export function listedBots(bots: ReadonlyArray<Bot>): ReadonlyArray<Bot> {
  return sortBots(bots.filter(botListed));
}

/** A bot as one connected environment knows it. */
export interface EnvironmentBot {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}

/**
 * One bot across the connected environments, as its single row in a list. `environmentId` and
 * `bot` are the record the row opens: the copy that runs the bot, or is still moving it away.
 */
export interface BotRow extends EnvironmentBot {
  /**
   * The computer that runs the bot is not connected, so the row opens the newest read-only copy
   * here: its history so far, with no way to send. `bot.home` names that computer.
   */
  readonly offline: boolean;
  /** The bot ran somewhere else before, so the row names the computer it runs on. */
  readonly moved: boolean;
  /** The bot's other records: the read-only copies its moves left behind. */
  readonly copies: ReadonlyArray<EnvironmentBot>;
}

/**
 * One row per bot, however many environments hold a record of it. A move leaves a read-only
 * copy behind, so a client connected to both computers sees the bot twice; the row resolves to
 * the computer that runs it. Two records that both run the bot are both kept, so the user sees
 * the conflict instead of one copy going quiet.
 */
export function botRows(records: ReadonlyArray<EnvironmentBot>): ReadonlyArray<BotRow> {
  const byBot = new Map<BotId, Array<EnvironmentBot>>();
  for (const record of records) {
    const group = byBot.get(record.bot.id);
    if (group === undefined) byBot.set(record.bot.id, [record]);
    else group.push(record);
  }
  const rows: Array<BotRow> = [];
  for (const group of byBot.values()) {
    const running = group.filter((record) => botRunsHere(record.bot));
    // A bot that is still moving runs nowhere else yet: the user may keep it where it was.
    const opened =
      running.length > 0
        ? running
        : group.filter((record) => record.bot.home?.state === "moving").slice(0, 1);
    const offline = opened.length === 0;
    const shown = offline
      ? [
          group.reduce((newest, record) =>
            (record.bot.home?.since ?? "") > (newest.bot.home?.since ?? "") ? record : newest,
          ),
        ]
      : opened;
    for (const record of shown) {
      const copies = group.filter((other) => !shown.includes(other));
      rows.push({
        ...record,
        offline,
        moved: offline || copies.length > 0 || record.bot.arrivedFrom !== undefined,
        copies,
      });
    }
  }
  const order = new Map(sortBots(rows.map((row) => row.bot)).map((bot, index) => [bot, index]));
  return rows.sort((left, right) => (order.get(left.bot) ?? 0) - (order.get(right.bot) ?? 0));
}

/**
 * The computer a bot's row names: none until the bot has moved, then the one that runs it.
 * `label` names a connected environment; an offline row names the computer its copy points at.
 */
export const botRowMachine = (
  row: BotRow,
  label: (environmentId: EnvironmentId) => string | undefined,
): string | null =>
  row.moved ? ((row.offline ? row.bot.home?.label : label(row.environmentId)) ?? null) : null;

/**
 * A bot's home computer reads as offline only after this long without a connection. Links drop
 * and return as networks change, and one drop is not the computer going away.
 */
export const BOT_HOME_OFFLINE_AFTER_MS = 15_000;

/**
 * How this client reaches a bot's home computer. `connecting` may still succeed, so it counts as
 * offline only once it has lasted `BOT_HOME_OFFLINE_AFTER_MS`. `unreachable` is settled: the
 * client has no connection to that computer, or the connection gave up.
 */
export type BotHomeReach = "connected" | "connecting" | "unreachable";

export function botHomeReach(phase: EnvironmentConnectionPhase | null): BotHomeReach {
  switch (phase) {
    case "connected":
      return "connected";
    // Starting up, retrying, or this device between networks: all may come back on their own.
    case "available":
    case "connecting":
    case "reconnecting":
    case "offline":
      return "connecting";
    case "error":
    case "unsupported":
    case null:
      return "unreachable";
  }
}

/** Whether a bot's thread shows its home computer as offline; `waitedOut` is the delay passing. */
export const botHomeOffline = (reach: BotHomeReach, waitedOut: boolean): boolean =>
  reach === "unreachable" || (reach === "connecting" && waitedOut);

/** The bot a thread's `bot:` tag names, if the environment still has it. */
export function threadBot(
  bots: ReadonlyArray<Bot> | null | undefined,
  tags: ReadonlyArray<string> | undefined,
): Bot | null {
  const id = botIdFromThreadTags(tags);
  if (id === undefined) return null;
  return bots?.find((bot) => bot.id === id) ?? null;
}

/**
 * The queue-or-steer choice for a follow-up sent while a turn runs. A bot chat (a bot's own
 * thread or a group chat) has its own setting; a project thread a bot dispatched is a project thread.
 */
export function threadFollowUpBehavior<Behavior>(
  tags: ReadonlyArray<string> | undefined,
  behaviors: { readonly project: Behavior; readonly bot: Behavior },
): Behavior {
  const botChat =
    botIdFromThreadTags(tags) !== undefined || botGroupIdFromThreadTags(tags) !== undefined;
  return botChat ? behaviors.bot : behaviors.project;
}

/** The bot's name after its emoji, for places that show text only. */
export function botLabel(bot: Pick<Bot, "avatar" | "displayName">): string {
  return bot.avatar.kind === "emoji" ? `${bot.avatar.emoji} ${bot.displayName}` : bot.displayName;
}

/**
 * The bots a group may list: every bot that is not private, and its current members even if they
 * became private since, so they can still be removed.
 */
export function botGroupMemberChoices(
  bots: ReadonlyArray<Bot>,
  members: ReadonlyArray<BotId>,
): ReadonlyArray<Bot> {
  return sortBots(bots).filter((bot) => !bot.private || members.includes(bot.id));
}

/** Adds a member at the end, keeping speaking order, or removes one. */
export function toggleBotGroupMember(
  members: ReadonlyArray<BotId>,
  botId: BotId,
  member: boolean,
): ReadonlyArray<BotId> {
  const without = members.filter((id) => id !== botId);
  return member ? [...without, botId] : without;
}

export const botGroupMembersValid = (members: ReadonlyArray<BotId>) =>
  members.length >= BOT_GROUP_MIN_MEMBERS && members.length <= BOT_GROUP_MAX_MEMBERS;

/** The members' names in speaking order; a bot deleted since is left out. */
export function botGroupMemberNames(
  group: Pick<BotGroup, "members">,
  bots: ReadonlyArray<Bot> | null,
): ReadonlyArray<string> {
  return group.members.flatMap((id) => bots?.find((bot) => bot.id === id)?.displayName ?? []);
}

/** Moves one model chain entry by `offset` places; out-of-range moves leave the chain as is. */
export function moveModelChainEntry<T>(
  chain: ReadonlyArray<T>,
  index: number,
  offset: -1 | 1,
): ReadonlyArray<T> {
  const target = index + offset;
  if (index < 0 || index >= chain.length || target < 0 || target >= chain.length) return chain;
  const next = [...chain];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

const sameMemoryKey = (left: BotMemoryKey, right: BotMemoryKey) =>
  left.type === right.type && left.slug === right.slug;

/**
 * A file-safe slug for a new memory entry. Names with no ASCII letters or digits, such as
 * Chinese ones, fall back to `entry`. A number suffix keeps it apart from an entry of the same type.
 */
export function newBotMemorySlug(
  name: string,
  type: BotMemoryEntry["type"],
  existing: ReadonlyArray<BotMemoryKey>,
): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 56)
      .replace(/-+$/, "") || "entry";
  let slug = base;
  for (let suffix = 2; existing.some((key) => sameMemoryKey(key, { type, slug })); suffix += 1) {
    slug = `${base}-${suffix}`;
  }
  return slug;
}

/**
 * True while a run or background work is going. Changing the bot reopens the thread's session,
 * so the server refuses it until that work finishes.
 */
export function botSwitchBlockedByWork(
  thread: Pick<EnvironmentThreadShell, "runtime" | "pendingBackgroundTasks">,
): boolean {
  return threadRuntimeIsActive(thread.runtime) || thread.pendingBackgroundTasks.length > 0;
}

export const BOT_AVATAR_COLORS = [
  "#6366f1",
  "#0ea5e9",
  "#14b8a6",
  "#22c55e",
  "#eab308",
  "#f97316",
  "#ef4444",
  "#ec4899",
  "#64748b",
] as const;

export const DEFAULT_BOT_AVATAR: Extract<BotAvatar, { kind: "emoji" }> = {
  kind: "emoji",
  emoji: "🤖",
  color: BOT_AVATAR_COLORS[0],
};

/** A chain entry in a form. The id keeps a row's identity when entries repeat or move. */
export interface ModelChainDraftEntry {
  readonly id: string;
  readonly selection: ModelSelection;
}

let lastModelChainEntryId = 0;
export function modelChainDraftEntry(selection: ModelSelection): ModelChainDraftEntry {
  return { id: `model-${++lastModelChainEntryId}`, selection };
}

export interface BotDraft {
  readonly displayName: string;
  readonly avatar: BotAvatar;
  readonly persona: string;
  readonly rules: string;
  readonly primary: boolean;
  readonly private: boolean;
  readonly modelChain: ReadonlyArray<ModelChainDraftEntry>;
}

export function emptyBotDraft(): BotDraft {
  return {
    displayName: "",
    avatar: DEFAULT_BOT_AVATAR,
    persona: "",
    rules: "",
    primary: false,
    private: false,
    modelChain: [],
  };
}

export function botToDraft(bot: Bot): BotDraft {
  return {
    displayName: bot.displayName,
    avatar: migrateBotAvatar(bot.avatar),
    persona: bot.persona,
    rules: bot.rules,
    primary: bot.primary,
    private: bot.private,
    modelChain: bot.modelChain.map(modelChainDraftEntry),
  };
}

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** True when two drafts would save the same bot; row ids do not count. */
export function botDraftsEqual(left: BotDraft, right: BotDraft): boolean {
  return sameJson(
    { ...left, modelChain: left.modelChain.map((entry) => entry.selection) },
    { ...right, modelChain: right.modelChain.map((entry) => entry.selection) },
  );
}

/** The create input for a new bot's draft, or null while it has no name. */
export function botCreateFromDraft(draft: BotDraft): BotCreateInput | null {
  const displayName = draft.displayName.trim();
  if (!displayName) return null;
  return {
    displayName,
    avatar: draft.avatar,
    persona: draft.persona,
    rules: draft.rules,
    primary: draft.primary,
    private: draft.private,
    modelChain: draft.modelChain.map((entry) => entry.selection),
  };
}

/** Only the fields the draft changed, so a save never writes back a stale copy of the rest. */
export function botUpdateFromDraft(bot: Bot, draft: BotDraft): BotUpdateInput | null {
  const displayName = draft.displayName.trim();
  const update: { -readonly [K in keyof BotUpdateInput]: BotUpdateInput[K] } = { id: bot.id };
  if (displayName !== bot.displayName) update.displayName = displayName;
  if (!sameJson(draft.avatar, bot.avatar)) update.avatar = draft.avatar;
  if (draft.persona !== bot.persona) update.persona = draft.persona;
  if (draft.rules !== bot.rules) update.rules = draft.rules;
  if (draft.primary !== bot.primary) update.primary = draft.primary;
  if (draft.private !== bot.private) update.private = draft.private;
  const modelChain = draft.modelChain.map((entry) => entry.selection);
  if (!sameJson(modelChain, bot.modelChain)) update.modelChain = modelChain;
  return Object.keys(update).length > 1 ? update : null;
}

export interface BotMemoryDraft {
  /** Null for a new entry: the slug comes from the name when it saves. */
  readonly key: BotMemoryKey | null;
  readonly type: BotMemoryType;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly pinned?: boolean | undefined;
}

export function emptyBotMemoryDraft(): BotMemoryDraft {
  return { key: null, type: "user", name: "", description: "", body: "", pinned: false };
}

export function botMemoryToDraft(entry: BotMemoryEntry): BotMemoryDraft {
  return {
    key: { type: entry.type, slug: entry.slug },
    type: entry.type,
    name: entry.name,
    description: entry.description,
    body: entry.body,
    ...(entry.pinned === true ? { pinned: true } : {}),
  };
}

const decodeMemoryEntry = Schema.decodeUnknownOption(BotMemoryEntry);

/**
 * The entry to write, checked with the server's schema, or null when a field is invalid. An
 * existing entry keeps its slug. A type change gets a fresh slug, so it never overwrites an
 * entry of the new type; the caller then deletes the old key.
 */
export function botMemoryEntryFromDraft(
  draft: BotMemoryDraft,
  existing: ReadonlyArray<BotMemoryKey>,
): BotMemoryEntry | null {
  const slug =
    draft.key !== null && draft.key.type === draft.type
      ? draft.key.slug
      : newBotMemorySlug(draft.name, draft.type, existing);
  return Option.getOrNull(
    decodeMemoryEntry({
      type: draft.type,
      slug,
      name: draft.name.trim(),
      description: draft.description.trim(),
      body: draft.body,
      ...(draft.pinned === true ? { pinned: true } : {}),
    }),
  );
}

/** Names typed as a list, split on commas and new lines, trimmed and without repeats. */
export function parseAllowlistItems(raw: string): Array<string> {
  const seen = new Set<string>();
  const items: Array<string> = [];
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    items.push(trimmed);
  }
  return items;
}

export function formatAllowlistItems(items: ReadonlyArray<string>): string {
  return items.join(", ");
}

export function botToolPermissionEntries(
  permissions: Bot["toolPermissions"],
): ReadonlyArray<readonly [string, BotToolPermission]> {
  return Object.entries(permissions).sort(([left], [right]) => left.localeCompare(right));
}

/** The server refused a move because the bot is replying; the client offers to wait or stop. */
export function isBotMoveBusyRefusal(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly _tag?: unknown })._tag === "BotMoveError" &&
    (error as { readonly reason?: unknown }).reason === "busy"
  );
}

export interface DispatchedThreadTask {
  readonly targetThreadId: ThreadId;
  readonly fallbackTitle: string | null;
}

export type DispatchedThreadLiveStatus = "running" | "needs_attention" | "failed" | "idle";

export function resolveDispatchedThreadLiveStatus(
  shell: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "runtime"
    | "remoteWorking"
  > | null,
): DispatchedThreadLiveStatus {
  if (shell === null) return "idle";
  if (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    (shell.pendingSubagentRequest !== undefined && shell.pendingSubagentRequest !== null) ||
    (shell.pendingGuestMessageCount ?? 0) > 0
  ) {
    return "needs_attention";
  }
  if (shell.runtime?.status === "failed") {
    return "failed";
  }
  if (threadRuntimeIsActive(shell.runtime) || shell.remoteWorking === true) {
    return "running";
  }
  return "idle";
}

export function collectDispatchedThreadsByRun(
  items: ReadonlyArray<{
    readonly item: {
      readonly type: string;
      readonly runId?: RunId | null;
      readonly targetThreadId?: ThreadId;
      readonly title?: string | null;
    };
  }>,
): ReadonlyMap<RunId, ReadonlyArray<DispatchedThreadTask>> {
  const byRun = new Map<RunId, Array<DispatchedThreadTask>>();
  const seenByRun = new Map<RunId, Set<ThreadId>>();
  for (const entry of items) {
    const { item } = entry;
    if (item.type !== "thread_created" || !item.runId || !item.targetThreadId) continue;
    let seen = seenByRun.get(item.runId);
    if (seen === undefined) {
      seen = new Set();
      seenByRun.set(item.runId, seen);
    }
    if (seen.has(item.targetThreadId)) continue;
    seen.add(item.targetThreadId);
    const list = byRun.get(item.runId) ?? [];
    list.push({ targetThreadId: item.targetThreadId, fallbackTitle: item.title ?? null });
    byRun.set(item.runId, list);
  }
  return byRun;
}

export interface BotMemoryMaintenance {
  readonly tasks: ReadonlyArray<ScheduledTask>;
  readonly review: ScheduledTask | null;
  readonly tidy: ScheduledTask | null;
  /** On while either task runs on its schedule; one switch turns both on or off. */
  readonly enabled: boolean;
  /** Every task is held by a policy, so the switch cannot change them. */
  readonly blocked: boolean;
}

/** The two system tasks that review a bot's chats and tidy its memories. */
export function botMemoryMaintenance(
  tasks: ReadonlyArray<ScheduledTask>,
  botId: BotId,
): BotMemoryMaintenance {
  const own = tasks.filter(
    (task) => task.botId === botId && botMemoryMaintenanceTaskKind(task) !== null,
  );
  return {
    tasks: own,
    review: own.find((task) => botMemoryMaintenanceTaskKind(task) === "review") ?? null,
    tidy: own.find((task) => botMemoryMaintenanceTaskKind(task) === "tidy") ?? null,
    enabled: own.some((task) => task.enabled),
    blocked: own.every((task) => task.blockedByPolicy !== undefined),
  };
}
