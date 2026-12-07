import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { BotAvatar } from "@t3tools/contracts";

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

/** Parses positive integer Telegram user IDs separated by commas, whitespace or newlines. */
export function parseTelegramOwnerIds(raw: string): {
  readonly ids: Array<number>;
  readonly invalid: ReadonlyArray<string>;
} {
  const seen = new Set<number>();
  const ids: Array<number> = [];
  const invalid: Array<string> = [];
  for (const part of raw.split(/[\s,]+/)) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    if (!/^[1-9]\d*$/.test(trimmed)) {
      invalid.push(trimmed);
      continue;
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      invalid.push(trimmed);
      continue;
    }
    if (!seen.has(parsed)) {
      seen.add(parsed);
      ids.push(parsed);
    }
  }
  return { ids, invalid };
}

export function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0]) {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : String(error);
}
