import { characterRenderer } from "@t3tools/bot-character";
import { type Bot, type EnvironmentId } from "@t3tools/contracts";
import { requireOptionalNativeModule } from "expo";
import { widgetsDirectory } from "expo-widgets";
import { useEffect } from "react";

import { e2eeFetch, isE2eeOrigin } from "../../lib/e2eeFetch";
import { refreshAssetUrl } from "../../state/assets";
import { useAllEnvironmentBots } from "../../state/bots";
import { diffBotAvatarCache } from "./liveActivityBotAvatarCache.shared";

interface NativeBotAvatarControls {
  renderLiveActivityBotAvatar?(
    botId: string,
    kind: "svg" | "emoji" | "image",
    payload: string,
    colorHex: string | null,
    targetDirectory: string,
  ): Promise<boolean>;
  pruneLiveActivityBotAvatars?(
    activeBotIds: ReadonlyArray<string>,
    targetDirectory: string,
  ): Promise<number>;
}

const nativeControls = requireOptionalNativeModule<NativeBotAvatarControls>("T3NativeControls");
const renderedFingerprints = new Map<string, string>();
let syncQueue: Promise<void> = Promise.resolve();

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let output = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    output += alphabet[(triple >> 18) & 0x3f];
    output += alphabet[(triple >> 12) & 0x3f];
    output += i + 1 < bytes.length ? alphabet[(triple >> 6) & 0x3f] : "=";
    output += i + 2 < bytes.length ? alphabet[triple & 0x3f] : "=";
  }
  return output;
}

async function renderOneBotAvatar(
  environmentId: EnvironmentId,
  bot: Pick<Bot, "id" | "avatar">,
  targetDirectory: string,
): Promise<boolean> {
  const render = nativeControls?.renderLiveActivityBotAvatar;
  if (!render) return false;

  switch (bot.avatar.kind) {
    case "character": {
      if (!characterRenderer) return false;
      const player = characterRenderer.createPlayer({
        look: {
          shape: bot.avatar.shape,
          color: bot.avatar.color,
          ...(bot.avatar.material ? { material: bot.avatar.material } : {}),
        },
        state: "idle",
        size: 60,
        still: true,
      });
      return render(bot.id, "svg", player.still(), null, targetDirectory);
    }
    case "emoji": {
      return render(bot.id, "emoji", bot.avatar.emoji, bot.avatar.color, targetDirectory);
    }
    case "image": {
      const url = await refreshAssetUrl(environmentId, {
        _tag: "bot-avatar",
        botId: bot.id,
        assetId: bot.avatar.assetId,
      }).catch(() => null);
      if (!url) return false;
      // An encrypted relay refuses the plain request, and its token must not cross the relay.
      const response = await (isE2eeOrigin(url) ? e2eeFetch(url) : fetch(url)).catch(() => null);
      if (!response?.ok) return false;
      const buffer = await response.arrayBuffer().catch(() => null);
      if (!buffer || buffer.byteLength === 0) return false;
      return render(bot.id, "image", arrayBufferToBase64(buffer), null, targetDirectory);
    }
  }
}

async function syncBotsToAppGroup(
  entries: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly bot: Bot }>,
): Promise<void> {
  if (!widgetsDirectory || !nativeControls?.renderLiveActivityBotAvatar) return;

  const { toRender, activeBotIds } = diffBotAvatarCache(
    entries.map((entry) => entry.bot),
    renderedFingerprints,
  );
  const envByBotId = new Map(entries.map((entry) => [entry.bot.id, entry.environmentId]));

  for (const item of toRender) {
    const environmentId = envByBotId.get(item.id);
    if (!environmentId) continue;
    try {
      const ok = await renderOneBotAvatar(environmentId, item, widgetsDirectory);
      if (ok) {
        renderedFingerprints.set(item.id, item.fingerprint);
      }
    } catch {
      // Live Activity avatars are best-effort; fallback stays clean when a file is absent.
    }
  }

  if (nativeControls.pruneLiveActivityBotAvatars && entries.length > 0) {
    const activeSet = new Set(activeBotIds);
    for (const cachedId of renderedFingerprints.keys()) {
      if (!activeSet.has(cachedId)) renderedFingerprints.delete(cachedId);
    }
    await nativeControls.pruneLiveActivityBotAvatars(activeBotIds, widgetsDirectory).catch(() => 0);
  }
}

export function LiveActivityBotAvatarSync() {
  const rows = useAllEnvironmentBots();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes rendered bot avatar PNGs into the iOS App Group directory for the Live Activity widget extension
  useEffect(() => {
    if (rows.length === 0) return;
    const entries = rows.map((row) => ({ environmentId: row.environmentId, bot: row.bot }));
    syncQueue = syncQueue.then(() => syncBotsToAppGroup(entries));
  }, [rows]);

  return null;
}
