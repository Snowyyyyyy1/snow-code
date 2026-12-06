import type {
  Bot,
  BotMemoryEntry,
  BotToolPermission,
  ScheduledTaskSchedule,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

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
