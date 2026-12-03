import { type Bot, botIdFromThreadTags } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as BotMemoryStore from "./BotMemoryStore.ts";
import type * as BotStore from "./BotStore.ts";

export interface BotIdentitySlots {
  /** The bot's memory index; phase 2 fills it. */
  readonly memoryIndex?: string;
  /** How the bot should use `recall`; phase 2 fills it. */
  readonly recallRules?: string;
}

const section = (tag: string, body: string | undefined) => {
  const trimmed = body?.trim() ?? "";
  return trimmed === "" ? [] : [`<${tag}>\n${trimmed}\n</${tag}>`];
};

/**
 * Providers cache or resend this text by value, and Claude replaces its process when it changes,
 * so it holds only what the user edits: nothing per turn, per thread, or time-based.
 */
export function buildBotIdentity(bot: Bot, slots: BotIdentitySlots = {}): string {
  return [
    "<snow_bot_identity>",
    `You are ${JSON.stringify(bot.displayName)}, a bot the user set up in Snow Code. This thread belongs to you: answer as this bot in every reply, whichever model runs it. The persona and rules below are the user's own words.`,
    ...section("persona", bot.persona),
    ...section("rules", bot.rules),
    ...section("memory_index", slots.memoryIndex),
    ...section("recall_rules", slots.recallRules),
    "</snow_bot_identity>",
  ].join("\n\n");
}

export interface ResolvedBotIdentity {
  readonly text: string;
  /** The identity without the memory index, which changes whenever the bot writes a memory. */
  readonly key: string;
}

/** A thread whose bot is gone runs as a plain thread; the turn never fails over it. */
export const resolveBotIdentity = Effect.fn("BotIdentity.resolve")(function* (
  botStore: BotStore.BotStore["Service"],
  memoryStore: BotMemoryStore.BotMemoryStore["Service"] | undefined,
  tags: ReadonlyArray<string> | undefined,
) {
  const botId = botIdFromThreadTags(tags);
  if (botId === undefined) return undefined;
  return yield* botStore.get(botId).pipe(
    Effect.flatMap((bot) =>
      (memoryStore === undefined ? Effect.succeed("") : memoryStore.memoryIndex(botId)).pipe(
        Effect.map((memoryIndex): ResolvedBotIdentity => ({
          text: buildBotIdentity(bot, { memoryIndex }),
          key: buildBotIdentity(bot),
        })),
      ),
    ),
    Effect.catch((cause) =>
      Effect.logWarning("Thread names a bot that could not be loaded; running without it.", {
        botId,
        cause,
      }).pipe(Effect.as(undefined)),
    ),
  );
});
