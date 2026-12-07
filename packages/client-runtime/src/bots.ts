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
  type ModelSelection,
  type ScheduledTask,
  botIdFromThreadTags,
  botMemoryMaintenanceTaskKind,
  botRunsHere,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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
 * The bots that run on their environment, sorted. A bot that moved to another computer leaves
 * a read-only copy behind, which lists and pickers leave out so each bot shows once.
 */
export function listedBots(bots: ReadonlyArray<Bot>): ReadonlyArray<Bot> {
  return sortBots(bots.filter(botRunsHere));
}

/** The bot a thread's `bot:` tag names, if the environment still has it. */
export function threadBot(
  bots: ReadonlyArray<Bot> | null | undefined,
  tags: ReadonlyArray<string> | undefined,
): Bot | null {
  const id = botIdFromThreadTags(tags);
  if (id === undefined) return null;
  return bots?.find((bot) => bot.id === id) ?? null;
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
    avatar: bot.avatar,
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
