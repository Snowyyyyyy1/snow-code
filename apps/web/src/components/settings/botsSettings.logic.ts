import { newBotMemorySlug } from "@t3tools/client-runtime/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type Bot,
  type BotAvatar,
  BotMemoryEntry,
  type BotMemoryKey,
  type BotMemoryType,
  type BotUpdateInput,
  type BotWorkStyle,
  type ModelSelection,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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

/** A chain entry in the form. The id keeps a row's identity when entries repeat or move. */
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
  readonly workStyle: BotWorkStyle;
  readonly modelChain: ReadonlyArray<ModelChainDraftEntry>;
}

export function botToDraft(bot: Bot): BotDraft {
  return {
    displayName: bot.displayName,
    avatar: bot.avatar,
    persona: bot.persona,
    rules: bot.rules,
    primary: bot.primary,
    private: bot.private,
    workStyle: bot.workStyle,
    modelChain: bot.modelChain.map(modelChainDraftEntry),
  };
}

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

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
  if (draft.workStyle !== bot.workStyle) update.workStyle = draft.workStyle;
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
}

export function emptyBotMemoryDraft(): BotMemoryDraft {
  return { key: null, type: "user", name: "", description: "", body: "" };
}

export function botMemoryToDraft(entry: BotMemoryEntry): BotMemoryDraft {
  return {
    key: { type: entry.type, slug: entry.slug },
    type: entry.type,
    name: entry.name,
    description: entry.description,
    body: entry.body,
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
    }),
  );
}

export function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0]) {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : String(error);
}
