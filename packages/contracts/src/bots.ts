import { migrateLook } from "@t3tools/bot-character/catalog";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ForwardCompatibleArray,
  IsoDateTime,
  MessageId,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { isRuntimeModeAbove, type RuntimeMode } from "./providerPolicy.ts";

const BOT_DISPLAY_NAME_MAX_LENGTH = 64;
const BOT_PERSONA_MAX_LENGTH = 12_000;
const BOT_RULES_MAX_LENGTH = 12_000;

// The id names the bot's directory on disk, so it must never carry a path separator.
export const BotId = TrimmedNonEmptyString.check(Schema.isUUID()).pipe(Schema.brand("BotId"));
export type BotId = typeof BotId.Type;

// A thread's bot identity is `bot:<id>`. A project thread opened from a bot carries
// `bot-dispatched:<id>` instead so reports, panels, recall and privacy stay linked without
// injecting the bot's identity or tools.
const BOT_THREAD_TAG_PREFIX = "bot:";
const BOT_DISPATCHED_TAG_PREFIX = "bot-dispatched:";

export const botThreadTag = (botId: BotId): string => `${BOT_THREAD_TAG_PREFIX}${botId}`;

export const isBotThreadTag = (tag: string): boolean => tag.startsWith(BOT_THREAD_TAG_PREFIX);

export const botDispatchedTag = (botId: BotId): string => `${BOT_DISPATCHED_TAG_PREFIX}${botId}`;

const isBotId = Schema.is(BotId);

function prefixedBotId(tags: ReadonlyArray<string> | undefined, prefix: string): BotId | undefined {
  for (const tag of tags ?? []) {
    if (!tag.startsWith(prefix)) continue;
    const id = tag.slice(prefix.length);
    if (isBotId(id)) return id;
  }
  return undefined;
}

/** The first `bot:` tag naming a valid bot id. */
export function botIdFromThreadTags(tags: ReadonlyArray<string> | undefined): BotId | undefined {
  return prefixedBotId(tags, BOT_THREAD_TAG_PREFIX);
}

/** The first `bot-dispatched:` tag naming a valid bot id. */
export function dispatchedBotIdFromThreadTags(
  tags: ReadonlyArray<string> | undefined,
): BotId | undefined {
  return prefixedBotId(tags, BOT_DISPATCHED_TAG_PREFIX);
}

/** The bot that owns this thread: its `bot:` identity, or else the bot that dispatched it. */
export function botOwnerIdFromThreadTags(
  tags: ReadonlyArray<string> | undefined,
): BotId | undefined {
  return botIdFromThreadTags(tags) ?? dispatchedBotIdFromThreadTags(tags);
}

/** The tags a launched project thread gets from its caller: dispatch ownership, not bot identity. */
export function dispatchedThreadTags(tags: ReadonlyArray<string> | undefined): Array<string> {
  const botId = botOwnerIdFromThreadTags(tags);
  return botId === undefined ? [] : [botDispatchedTag(botId)];
}

const BOT_MEMORY_TIDY_TASK_ID_PREFIX = "scheduled-task:bot-memory-tidy:";
const BOT_MEMORY_REVIEW_TASK_ID_PREFIX = "scheduled-task:bot-memory-review:";

export const botMemoryTidyTaskId = (botId: BotId): string =>
  `${BOT_MEMORY_TIDY_TASK_ID_PREFIX}${botId}`;

export const botMemoryReviewTaskId = (botId: BotId): string =>
  `${BOT_MEMORY_REVIEW_TASK_ID_PREFIX}${botId}`;

export type BotMemoryMaintenanceTaskKind = "tidy" | "review";

export function botMemoryMaintenanceTaskKind(task: {
  readonly id: string;
  readonly botId?: BotId | undefined;
}): BotMemoryMaintenanceTaskKind | null {
  if (task.botId === undefined) return null;
  if (task.id === botMemoryTidyTaskId(task.botId)) return "tidy";
  if (task.id === botMemoryReviewTaskId(task.botId)) return "review";
  return null;
}

export function isBotMemoryMaintenanceTask(task: {
  readonly id: string;
  readonly botId?: BotId | undefined;
}): boolean {
  return botMemoryMaintenanceTaskKind(task) !== null;
}

// The server clamps new threads to this mode and refuses user commands that go above it.
export const PRIVATE_BOT_MAX_RUNTIME_MODE: RuntimeMode = "auto";

/** Whether a private bot would put a thread in this mode above its ceiling. */
export const privateBotExceedsRuntimeMode = (
  bot: { readonly private: boolean },
  runtimeMode: RuntimeMode,
): boolean => bot.private && isRuntimeModeAbove(runtimeMode, PRIVATE_BOT_MAX_RUNTIME_MODE);

const BotDisplayName = TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_DISPLAY_NAME_MAX_LENGTH));
const BotPersona = Schema.String.check(Schema.isMaxLength(BOT_PERSONA_MAX_LENGTH));
const BotRules = Schema.String.check(Schema.isMaxLength(BOT_RULES_MAX_LENGTH));

export const BotAvatar = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("emoji"),
    emoji: TrimmedNonEmptyString.check(Schema.isMaxLength(16)),
    color: Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/)),
  }),
  // A client sends the pending upload's attachment id; the server stores the file with the bot and
  // replaces the id with the stored file's name.
  Schema.Struct({
    kind: Schema.Literal("image"),
    assetId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  // Drawn by an optional character renderer; clients without one show the name's first letter.
  Schema.Struct({
    kind: Schema.Literal("character"),
    shape: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
    color: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
    // Open like shape and color, so a client that predates a material still reads the bot.
    material: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
  }),
]);
export type BotAvatar = typeof BotAvatar.Type;

export const migrateBotAvatar = (avatar: BotAvatar): BotAvatar =>
  avatar.kind === "character" ? { ...avatar, ...migrateLook(avatar) } : avatar;

/** What a character is drawn in: its own vector art, or that art resampled into text. */
export const BOT_AVATAR_MATERIALS = ["solid", "ascii", "braille"] as const;
export type BotAvatarMaterial = (typeof BOT_AVATAR_MATERIALS)[number];

/** The material to draw; a missing or unknown one draws solid. */
export const botAvatarMaterial = (
  avatar: Extract<BotAvatar, { kind: "character" }>,
): BotAvatarMaterial =>
  BOT_AVATAR_MATERIALS.find((material) => material === avatar.material) ?? "solid";

/** Bot pictures: the formats every client can draw, and the largest upload the server keeps. */
export const BOT_AVATAR_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export const BOT_AVATAR_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

export const BotCapabilityMode = Schema.Literals(["inherit", "allowlist"]);
export type BotCapabilityMode = typeof BotCapabilityMode.Type;

export const BotCapabilities = Schema.Struct({
  skills: BotCapabilityMode,
  mcp: BotCapabilityMode,
  tools: BotCapabilityMode,
  skillAllow: Schema.Array(TrimmedNonEmptyString),
  mcpAllow: Schema.Array(TrimmedNonEmptyString),
  toolAllow: Schema.Array(TrimmedNonEmptyString),
});
export type BotCapabilities = typeof BotCapabilities.Type;

export const BotToolPermission = Schema.Literals(["allow", "ask", "deny"]);
export type BotToolPermission = typeof BotToolPermission.Type;

export const BotToolPermissions = Schema.Record(TrimmedNonEmptyString, BotToolPermission);
export type BotToolPermissions = typeof BotToolPermissions.Type;

/** Private chats only; a sender outside `ownerUserIds` is dropped. The bot token is a server secret. */
export const BotTelegramChannel = Schema.Struct({
  enabled: Schema.Boolean,
  ownerUserIds: Schema.Array(PositiveInt),
});
export type BotTelegramChannel = typeof BotTelegramChannel.Type;

export const BotChannels = Schema.Struct({
  telegram: Schema.optionalKey(BotTelegramChannel),
});
export type BotChannels = typeof BotChannels.Type;

export const BotMoveFailureReason = Schema.Literals([
  "busy",
  "not_here",
  "no_link",
  "offline",
  "outdated",
  "conflict",
  "too_large",
  "failed",
]);
export type BotMoveFailureReason = typeof BotMoveFailureReason.Type;

/**
 * Where a bot runs while it is not here: another environment, reached over a peer link. While
 * `moving`, neither copy takes writes; once `moved`, this copy is a read-only shadow. The union
 * leaves room for another kind of owner later, such as a snapshot service.
 */
export const BotHomeElsewhere = Schema.Struct({
  state: Schema.Literals(["moving", "moved"]),
  moveId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  label: Schema.String,
  since: IsoDateTime,
  /** The import was sent there and its answer was lost: a retry asks again. */
  confirmingImport: Schema.optionalKey(Schema.Boolean),
  /** For agents and logs; clients show `lastErrorReason` in their own words. */
  lastError: Schema.optionalKey(Schema.String),
  lastErrorReason: Schema.optionalKey(BotMoveFailureReason),
});
export type BotHomeElsewhere = typeof BotHomeElsewhere.Type;

/** The move that brought the bot here, so a retried import finds it. */
export const BotArrival = Schema.Struct({
  moveId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  label: Schema.String,
  at: IsoDateTime,
});
export type BotArrival = typeof BotArrival.Type;

export const Bot = Schema.Struct({
  id: BotId,
  displayName: BotDisplayName,
  avatar: BotAvatar,
  persona: BotPersona,
  rules: BotRules,
  /** Tried in order for the bot's new threads. Empty uses the global default. */
  modelChain: Schema.Array(ModelSelection),
  /** At most one bot is primary. */
  primary: Schema.Boolean,
  private: Schema.Boolean,
  mainThreadId: Schema.NullOr(ThreadId),
  capabilities: BotCapabilities,
  toolPermissions: BotToolPermissions,
  channels: Schema.optionalKey(BotChannels),
  /** Absent: this environment runs the bot. */
  home: Schema.optionalKey(BotHomeElsewhere),
  arrivedFrom: Schema.optionalKey(BotArrival),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Bot = typeof Bot.Type;

export const botRunsHere = (bot: Pick<Bot, "home">): boolean => bot.home === undefined;

export const BotListInput = Schema.Struct({});
export type BotListInput = typeof BotListInput.Type;

export const BotListResult = Schema.Struct({
  bots: ForwardCompatibleArray(Bot),
});
export type BotListResult = typeof BotListResult.Type;

export const BotGetInput = Schema.Struct({ id: BotId });
export type BotGetInput = typeof BotGetInput.Type;

const BotEditableFields = {
  avatar: Schema.optionalKey(BotAvatar),
  persona: Schema.optionalKey(BotPersona),
  rules: Schema.optionalKey(BotRules),
  modelChain: Schema.optionalKey(Schema.Array(ModelSelection)),
  primary: Schema.optionalKey(Schema.Boolean),
  private: Schema.optionalKey(Schema.Boolean),
  capabilities: Schema.optionalKey(BotCapabilities),
  toolPermissions: Schema.optionalKey(BotToolPermissions),
  channels: Schema.optionalKey(BotChannels),
};

export const BotCreateInput = Schema.Struct({
  displayName: BotDisplayName,
  ...BotEditableFields,
});
export type BotCreateInput = typeof BotCreateInput.Type;

/** Absent fields keep their stored value. */
export const BotUpdateInput = Schema.Struct({
  id: BotId,
  displayName: Schema.optionalKey(BotDisplayName),
  mainThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  ...BotEditableFields,
});
export type BotUpdateInput = typeof BotUpdateInput.Type;

export const BotDeleteInput = Schema.Struct({ id: BotId });
export type BotDeleteInput = typeof BotDeleteInput.Type;

export const BotMutationResult = Schema.Struct({ bot: Bot });
export type BotMutationResult = typeof BotMutationResult.Type;

export const BotDeleteResult = Schema.Struct({ id: BotId });
export type BotDeleteResult = typeof BotDeleteResult.Type;

export const BOT_MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export const BotMemoryType = Schema.Literals(BOT_MEMORY_TYPES);
export type BotMemoryType = typeof BotMemoryType.Type;

// The slug names a file on disk, so it never carries a path separator or a dot.
export const BotMemorySlug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/));
export type BotMemorySlug = typeof BotMemorySlug.Type;

const SingleLine = (maxLength: number) =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(maxLength), Schema.isPattern(/^[^\r\n]*$/));

export const BOT_MEMORY_BODY_MAX_LENGTH = 4_000;

export const BotMemoryKey = Schema.Struct({ type: BotMemoryType, slug: BotMemorySlug });
export type BotMemoryKey = typeof BotMemoryKey.Type;

/** The bot thread whose turn wrote a memory, and the user message that started that turn. */
export const BotMemorySource = Schema.Struct({
  threadId: ThreadId,
  messageId: Schema.optionalKey(MessageId),
});
export type BotMemorySource = typeof BotMemorySource.Type;

export const BotMemoryEntry = Schema.Struct({
  ...BotMemoryKey.fields,
  name: SingleLine(100),
  /** The entry's line in the memory index. */
  description: SingleLine(200),
  body: Schema.String.check(Schema.isMaxLength(BOT_MEMORY_BODY_MAX_LENGTH)),
  /** When true, grouped under Pinned / Always in chat in the inspector. */
  pinned: Schema.optionalKey(Schema.Boolean),
  /** Set by the server on every write; a writer's own value is ignored. */
  updatedAt: Schema.optionalKey(IsoDateTime),
  /** Set by the server when a bot writes from its thread; absent for the user's edits. */
  source: Schema.optionalKey(BotMemorySource),
});
export type BotMemoryEntry = typeof BotMemoryEntry.Type;

export const BotMemoryListInput = Schema.Struct({ botId: BotId });
export type BotMemoryListInput = typeof BotMemoryListInput.Type;

export const BotMemoryListResult = Schema.Struct({
  entries: ForwardCompatibleArray(BotMemoryEntry),
});
export type BotMemoryListResult = typeof BotMemoryListResult.Type;

/** Creates the entry, or replaces the one with the same type and slug. */
export const BotMemoryWriteInput = Schema.Struct({ botId: BotId, entry: BotMemoryEntry });
export type BotMemoryWriteInput = typeof BotMemoryWriteInput.Type;

export const BotMemoryWriteResult = Schema.Struct({ entry: BotMemoryEntry });
export type BotMemoryWriteResult = typeof BotMemoryWriteResult.Type;

export const BotMemoryDeleteInput = Schema.Struct({ botId: BotId, ...BotMemoryKey.fields });
export type BotMemoryDeleteInput = typeof BotMemoryDeleteInput.Type;

export const BotMemoryDeleteResult = BotMemoryDeleteInput;
export type BotMemoryDeleteResult = typeof BotMemoryDeleteResult.Type;

/** An absolute path on the server: a Cindy teammate folder, or a Nowledge Mem JSON file. */
export const BotImportInput = Schema.Struct({ botId: BotId, path: TrimmedNonEmptyString });
export type BotImportInput = typeof BotImportInput.Type;

export const BotImportResult = Schema.Struct({
  /** `target` is `persona`, `rules`, or a memory as `<type>/<slug>`. */
  imported: ForwardCompatibleArray(Schema.Struct({ source: Schema.String, target: Schema.String })),
  skipped: ForwardCompatibleArray(Schema.Struct({ source: Schema.String, reason: Schema.String })),
});
export type BotImportResult = typeof BotImportResult.Type;

export class BotError extends Schema.TaggedError<BotError>()("BotError", {
  message: Schema.String,
  botId: Schema.optional(BotId),
  cause: Schema.optional(Schema.Defect()),
}) {}

export const BotMoveInput = Schema.Struct({
  id: BotId,
  environmentId: EnvironmentId,
  /** While the bot is still replying: wait for it, or stop it. Absent fails with `busy`. */
  whenBusy: Schema.optionalKey(Schema.Literals(["wait", "stop"])),
});
export type BotMoveInput = typeof BotMoveInput.Type;

/** Ends a move stuck on an unreachable environment and runs the bot here again. */
export const BotKeepHereInput = Schema.Struct({ id: BotId });
export type BotKeepHereInput = typeof BotKeepHereInput.Type;

export class BotMoveError extends Schema.TaggedError<BotMoveError>()("BotMoveError", {
  reason: BotMoveFailureReason,
  message: Schema.String,
  botId: Schema.optional(BotId),
}) {}

/** The shape BotFather issues; it goes into the Bot API's URL path, so nothing else is accepted. */
export const BotTelegramToken = TrimmedNonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^\d+:[A-Za-z0-9_-]+$/),
);

/** A string sets the token, null clears it. */
export const BotTelegramTokenSetInput = Schema.Struct({
  id: BotId,
  token: Schema.NullOr(BotTelegramToken),
});
export type BotTelegramTokenSetInput = typeof BotTelegramTokenSetInput.Type;

export const BotTelegramTokenGetInput = Schema.Struct({ id: BotId });
export type BotTelegramTokenGetInput = typeof BotTelegramTokenGetInput.Type;

/** Whether a token is stored; the token itself never leaves the server. */
export const BotTelegramTokenStatus = Schema.Struct({
  id: BotId,
  tokenSet: Schema.Boolean,
});
export type BotTelegramTokenStatus = typeof BotTelegramTokenStatus.Type;

// The id names the group's file on disk, so it must never carry a path separator.
export const BotGroupId = TrimmedNonEmptyString.check(Schema.isUUID()).pipe(
  Schema.brand("BotGroupId"),
);
export type BotGroupId = typeof BotGroupId.Type;

// A group chat's thread carries `bot-group:<id>` and no `bot:` tag; its members speak from their own threads.
const BOT_GROUP_THREAD_TAG_PREFIX = "bot-group:";

export const botGroupThreadTag = (groupId: BotGroupId): string =>
  `${BOT_GROUP_THREAD_TAG_PREFIX}${groupId}`;

const isBotGroupId = Schema.is(BotGroupId);

/** The group whose chat this thread is, from its first `bot-group:` tag naming a valid id. */
export function botGroupIdFromThreadTags(
  tags: ReadonlyArray<string> | undefined,
): BotGroupId | undefined {
  for (const tag of tags ?? []) {
    if (!tag.startsWith(BOT_GROUP_THREAD_TAG_PREFIX)) continue;
    const id = tag.slice(BOT_GROUP_THREAD_TAG_PREFIX.length);
    if (isBotGroupId(id)) return id;
  }
  return undefined;
}

/** `mention`: only @-named members answer. `round-robin`: @-named members, else the next in turn. */
export const BotGroupMode = Schema.Literals(["mention", "round-robin"]);
export type BotGroupMode = typeof BotGroupMode.Type;

export const BOT_GROUP_MIN_MEMBERS = 2;
export const BOT_GROUP_MAX_MEMBERS = 8;

const BotGroupMembers = Schema.Array(BotId).check(
  Schema.isMinLength(BOT_GROUP_MIN_MEMBERS),
  Schema.isMaxLength(BOT_GROUP_MAX_MEMBERS),
);

export const BotGroup = Schema.Struct({
  id: BotGroupId,
  title: BotDisplayName,
  threadId: ThreadId,
  /** In speaking order for round-robin. */
  members: BotGroupMembers,
  mode: BotGroupMode,
  /** The thread each member answers the group from, made when it first speaks. */
  memberThreads: Schema.Record(BotId, ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotGroup = typeof BotGroup.Type;

export const BotGroupListInput = Schema.Struct({});
export type BotGroupListInput = typeof BotGroupListInput.Type;

export const BotGroupListResult = Schema.Struct({
  groups: ForwardCompatibleArray(BotGroup),
});
export type BotGroupListResult = typeof BotGroupListResult.Type;

export const BotGroupCreateInput = Schema.Struct({
  title: BotDisplayName,
  members: BotGroupMembers,
  mode: BotGroupMode,
});
export type BotGroupCreateInput = typeof BotGroupCreateInput.Type;

/** Absent fields keep their stored value; `members` replaces the whole list. */
export const BotGroupUpdateInput = Schema.Struct({
  id: BotGroupId,
  members: Schema.optionalKey(BotGroupMembers),
  mode: Schema.optionalKey(BotGroupMode),
});
export type BotGroupUpdateInput = typeof BotGroupUpdateInput.Type;

export const BotGroupDeleteInput = Schema.Struct({ id: BotGroupId });
export type BotGroupDeleteInput = typeof BotGroupDeleteInput.Type;

export const BotGroupMutationResult = Schema.Struct({ group: BotGroup });
export type BotGroupMutationResult = typeof BotGroupMutationResult.Type;

export const BotGroupDeleteResult = Schema.Struct({ id: BotGroupId });
export type BotGroupDeleteResult = typeof BotGroupDeleteResult.Type;
