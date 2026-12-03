import {
  type Bot,
  type BotMemoryEntry,
  type BotMemoryKey,
  botIdFromThreadTags,
} from "@t3tools/contracts";

import { type EnvironmentThreadShell, threadRuntimeIsActive } from "./state/models.ts";

/** The primary bot first, then by name. */
export function sortBots(bots: ReadonlyArray<Bot>): ReadonlyArray<Bot> {
  return [...bots].sort(
    (left, right) =>
      Number(right.primary) - Number(left.primary) ||
      left.displayName.localeCompare(right.displayName),
  );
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
 * True while a run or background work is going. The thread's current turn keeps the identity it
 * started with, so a new bot applies from the next turn.
 */
export function botSwitchWaitsForNextTurn(
  thread: Pick<EnvironmentThreadShell, "runtime" | "pendingBackgroundTasks">,
): boolean {
  return threadRuntimeIsActive(thread.runtime) || thread.pendingBackgroundTasks.length > 0;
}
