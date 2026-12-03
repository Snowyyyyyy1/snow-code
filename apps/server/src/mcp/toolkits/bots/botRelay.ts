import { type Bot, BotId, MessageId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** The most bot-to-bot steps one request may take, consults and handoffs together. */
export const MAX_BOT_HOPS = 3;

/** The bots a request passed through: the bot that started it first, the receiving bot last. */
export type BotChain = ReadonlyArray<BotId>;

// Only the server writes this id, so a bot cannot shorten its own chain.
const RELAY_MESSAGE_PREFIX = "bot-relay:";
const isBotId = Schema.is(BotId);

/** The id of a message a bot sent another bot, which carries the chain to the receiving turn. */
export const relayMessageId = (chain: BotChain, nonce: string): MessageId =>
  MessageId.make(`${RELAY_MESSAGE_PREFIX}${nonce}:${chain.join(",")}`);

function chainFromMessageId(messageId: string): BotChain | undefined {
  if (!messageId.startsWith(RELAY_MESSAGE_PREFIX)) return undefined;
  const ids = messageId.slice(messageId.lastIndexOf(":") + 1).split(",");
  return ids.length > 1 && ids.every(isBotId) ? ids : undefined;
}

/**
 * The chain the caller's turn belongs to. A turn started by another bot's message continues that
 * chain; any other turn starts a new one at the caller.
 */
export function callerChain(caller: BotId, turnMessageId: string | undefined): BotChain {
  const carried = turnMessageId === undefined ? undefined : chainFromMessageId(turnMessageId);
  return carried?.at(-1) === caller ? carried : [caller];
}

/** The chain with `target` appended, or why the step is refused. */
export function extendChain(
  chain: BotChain,
  target: Pick<Bot, "id" | "displayName">,
): { readonly chain: BotChain; readonly hop: number } | { readonly refused: string } {
  if (chain.includes(target.id)) {
    return {
      refused: `${JSON.stringify(target.displayName)} already took part in this request, and a request never goes back to a bot it passed through. Answer the owner yourself.`,
    };
  }
  const hop = chain.length;
  if (hop > MAX_BOT_HOPS) {
    return {
      refused: `This request already went through ${MAX_BOT_HOPS} bot-to-bot steps, the limit. Answer the owner yourself.`,
    };
  }
  return { chain: [...chain, target.id], hop };
}

/** The bot `ref` names by id or by display name, ignoring case, or why none matches. */
export function findBot(
  bots: ReadonlyArray<Bot>,
  ref: string,
  caller: BotId,
): { readonly bot: Bot } | { readonly refused: string } {
  const wanted = ref.trim();
  const byId = bots.find((bot) => bot.id === wanted);
  if (byId !== undefined) return { bot: byId };
  const named = bots.filter((bot) => bot.displayName.toLowerCase() === wanted.toLowerCase());
  if (named.length === 1) return { bot: named[0]! };
  const reachable = (named.length > 1 ? named : bots).filter(
    (bot) => bot.id !== caller && !bot.private,
  );
  const listed =
    reachable.length === 0
      ? "none"
      : reachable.map((bot) => `${JSON.stringify(bot.displayName)} (${bot.id})`).join(", ");
  return {
    refused:
      named.length > 1
        ? `Several bots are named ${JSON.stringify(wanted)}. Pass one id: ${listed}.`
        : `No bot is named ${JSON.stringify(wanted)}. Bots you can reach: ${listed}.`,
  };
}
