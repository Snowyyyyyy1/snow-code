import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const BOT_DISPLAY_NAME_MAX_LENGTH = 64;
const BOT_PERSONA_MAX_LENGTH = 12_000;
const BOT_RULES_MAX_LENGTH = 12_000;

// The id names the bot's directory on disk, so it must never carry a path separator.
export const BotId = TrimmedNonEmptyString.check(Schema.isUUID()).pipe(Schema.brand("BotId"));
export type BotId = typeof BotId.Type;

// A thread's bot is the thread tag `bot:<id>`; a thread carries at most one.
const BOT_THREAD_TAG_PREFIX = "bot:";

export const botThreadTag = (botId: BotId): string => `${BOT_THREAD_TAG_PREFIX}${botId}`;

export const isBotThreadTag = (tag: string): boolean => tag.startsWith(BOT_THREAD_TAG_PREFIX);

/** The tags a new thread copies from the thread that started it: its bot and nothing else. */
export const inheritedThreadTags = (tags: ReadonlyArray<string> | undefined): Array<string> =>
  (tags ?? []).filter(isBotThreadTag);

const BotDisplayName = TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_DISPLAY_NAME_MAX_LENGTH));
const BotPersona = Schema.String.check(Schema.isMaxLength(BOT_PERSONA_MAX_LENGTH));
const BotRules = Schema.String.check(Schema.isMaxLength(BOT_RULES_MAX_LENGTH));

export const BotAvatar = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("emoji"),
    emoji: TrimmedNonEmptyString.check(Schema.isMaxLength(16)),
    color: Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/)),
  }),
  Schema.Struct({
    kind: Schema.Literal("image"),
    assetId: TrimmedNonEmptyString,
  }),
]);
export type BotAvatar = typeof BotAvatar.Type;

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
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Bot = typeof Bot.Type;

/** A thread belongs to the bot its `bot:<id>` tag names. */
const BOT_THREAD_TAG_PREFIX = "bot:";

const isBotId = Schema.is(BotId);

/** The first `bot:` tag naming a valid bot id; a thread carries at most one. */
export function botIdFromThreadTags(tags: ReadonlyArray<string> | undefined): BotId | undefined {
  for (const tag of tags ?? []) {
    if (!tag.startsWith(BOT_THREAD_TAG_PREFIX)) continue;
    const id = tag.slice(BOT_THREAD_TAG_PREFIX.length);
    if (isBotId(id)) return id;
  }
  return undefined;
}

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

export class BotError extends Schema.TaggedError<BotError>()("BotError", {
  message: Schema.String,
  botId: Schema.optional(BotId),
  cause: Schema.optional(Schema.Defect()),
}) {}
