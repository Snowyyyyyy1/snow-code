import {
  BOT_MEMORY_TYPES,
  type Bot,
  type BotMemoryEntry,
  type BotMemoryType,
  type BotToolPermission,
  type ScheduledTaskSchedule,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export const BOT_MEMORY_INDEX_MAX_BYTES = 8 * 1024;

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/** Rough token estimate: CJK characters count ~1 token each, other text ~4 chars/token. */
export function estimateTokenCount(text: string): number {
  if (text.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return cjk + Math.ceil(other / 4);
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return `${kb >= 10 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
}

const memoryTypeOrder = (type: BotMemoryType) => BOT_MEMORY_TYPES.indexOf(type);
const escapeIndexText = (text: string) => text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Mirrors `BotMemoryStore`'s `MEMORY.md` index format so byte and token estimates stay faithful. */
export function renderBotMemoryIndex(entries: ReadonlyArray<BotMemoryEntry>): string {
  return entries
    .toSorted(
      (left, right) =>
        memoryTypeOrder(left.type) - memoryTypeOrder(right.type) ||
        left.slug.localeCompare(right.slug),
    )
    .map(
      (entry) =>
        `- [${entry.type}/${entry.slug}] ${escapeIndexText(entry.name)}: ${escapeIndexText(entry.description)}\n`,
    )
    .join("");
}

export interface BotPromptFootprint {
  readonly identityBytes: number;
  readonly identityTokens: number;
  readonly memoryIndexBytes: number;
  readonly memoryIndexTokens: number;
}

export function botPromptFootprint(
  bot: Pick<Bot, "persona" | "rules">,
  entries: ReadonlyArray<BotMemoryEntry>,
): BotPromptFootprint {
  const identityText = [bot.persona.trim(), bot.rules.trim()].filter(Boolean).join("\n\n");
  const memoryIndex = renderBotMemoryIndex(entries);
  return {
    identityBytes: utf8ByteLength(identityText),
    identityTokens: estimateTokenCount(identityText),
    memoryIndexBytes: utf8ByteLength(memoryIndex),
    memoryIndexTokens: estimateTokenCount(memoryIndex),
  };
}

export function botMemoryEntryKey(entry: Pick<BotMemoryEntry, "type" | "slug">): string {
  return `${entry.type}/${entry.slug}`;
}

export function filterBotMemories(
  entries: ReadonlyArray<BotMemoryEntry>,
  query: string,
): ReadonlyArray<BotMemoryEntry> {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return entries;
  return entries.filter((entry) => {
    const haystack =
      `${entry.name} ${entry.description} ${entry.body} ${entry.type} ${entry.slug}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export function groupBotMemories(entries: ReadonlyArray<BotMemoryEntry>): {
  readonly pinned: ReadonlyArray<BotMemoryEntry>;
  readonly searchable: ReadonlyArray<BotMemoryEntry>;
} {
  const pinned: Array<BotMemoryEntry> = [];
  const searchable: Array<BotMemoryEntry> = [];
  for (const entry of entries) {
    if (entry.pinned === true) pinned.push(entry);
    else searchable.push(entry);
  }
  return { pinned, searchable };
}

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
  return Object.entries(permissions).toSorted(([left], [right]) => left.localeCompare(right));
}

export function botCapabilitiesCustomCount(bot: Bot): number {
  let count = 0;
  if (bot.capabilities.skills === "allowlist") count += 1;
  if (bot.capabilities.mcp === "allowlist") count += 1;
  if (bot.capabilities.tools === "allowlist") count += 1;
  count += Object.keys(bot.toolPermissions).length;
  return count;
}

export function describeBotSchedule(
  schedule: ScheduledTaskSchedule,
  resolve: MessageResolver = m,
): string {
  switch (schedule.type) {
    case "cron":
      return schedule.timeZone
        ? `${schedule.expression} (${schedule.timeZone})`
        : schedule.expression;
    case "fixed_time":
      return schedule.weekdays && schedule.weekdays.length > 0
        ? resolve(msg`${{ time: schedule.timeOfDay }} · ${{ days: schedule.weekdays.length }}d/wk`)
        : resolve(msg`Daily at ${{ time: schedule.timeOfDay }}`);
    case "interval": {
      const minutes = Math.max(1, Math.round(schedule.everyMs / 60_000));
      if (minutes < 60) return resolve(msg`Every ${{ minutes }}m`);
      const hours = Math.round((minutes / 60) * 10) / 10;
      return resolve(msg`Every ${{ hours }}h`);
    }
    case "once":
      return resolve(msg`Once · ${{ at: schedule.runAt.slice(0, 16).replace("T", " ") }}`);
    case "webhook":
      return resolve(msg("Webhook"));
  }
}
