import { type Bot, type BotAvatar } from "@t3tools/contracts";

export function sanitizeBotAvatarFileId(botId: string): string | null {
  const trimmed = botId.trim();
  if (!trimmed) return null;
  const sanitized = trimmed.replace(/[^a-zA-Z0-9_-]/g, "_");
  return sanitized.length > 0 ? sanitized : null;
}

export function botAvatarFingerprint(avatar: BotAvatar): string {
  switch (avatar.kind) {
    case "character":
      return `character:${avatar.shape}:${avatar.color}:${avatar.material ?? "solid"}`;
    case "emoji":
      return `emoji:${avatar.emoji.trim()}:${avatar.color.trim().toLowerCase()}`;
    case "image":
      return `image:${avatar.assetId.trim()}`;
  }
}

export interface BotAvatarCacheCandidate {
  readonly botId: Bot["id"];
  readonly fingerprint: string;
}

export function diffBotAvatarCache(
  bots: ReadonlyArray<Pick<Bot, "id" | "avatar">>,
  cachedFingerprints: ReadonlyMap<string, string>,
): {
  readonly toRender: ReadonlyArray<Pick<Bot, "id" | "avatar"> & { readonly fingerprint: string }>;
  readonly activeBotIds: ReadonlyArray<string>;
} {
  const toRender: Array<Pick<Bot, "id" | "avatar"> & { readonly fingerprint: string }> = [];
  const activeBotIds: string[] = [];
  const seen = new Set<string>();

  for (const bot of bots) {
    if (seen.has(bot.id)) continue;
    seen.add(bot.id);
    activeBotIds.push(bot.id);
    const fingerprint = botAvatarFingerprint(bot.avatar);
    if (cachedFingerprints.get(bot.id) !== fingerprint) {
      toRender.push({ id: bot.id, avatar: bot.avatar, fingerprint });
    }
  }

  return { toRender, activeBotIds };
}
