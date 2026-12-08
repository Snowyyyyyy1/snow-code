import { BotId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  botAvatarFingerprint,
  diffBotAvatarCache,
  sanitizeBotAvatarFileId,
} from "./liveActivityBotAvatarCache.shared";

describe("liveActivityBotAvatarCache.shared", () => {
  it("sanitizes bot ids into safe file basenames", () => {
    expect(sanitizeBotAvatarFileId("00000000-0000-4000-8000-000000000001")).toBe(
      "00000000-0000-4000-8000-000000000001",
    );
    expect(sanitizeBotAvatarFileId("../evil/id")).toBe("___evil_id");
    expect(sanitizeBotAvatarFileId("   ")).toBeNull();
  });

  it("produces distinct fingerprints for avatar changes across all kinds", () => {
    expect(botAvatarFingerprint({ kind: "character", shape: "cloud", color: "blue" })).toBe(
      "character:cloud:blue:solid",
    );
    expect(
      botAvatarFingerprint({
        kind: "character",
        shape: "cloud",
        color: "blue",
        material: "braille",
      }),
    ).toBe("character:cloud:blue:braille");
    expect(botAvatarFingerprint({ kind: "emoji", emoji: "✨", color: "#FBBF24" })).toBe(
      "emoji:✨:#fbbf24",
    );
    expect(botAvatarFingerprint({ kind: "image", assetId: "avatar-1.png" })).toBe(
      "image:avatar-1.png",
    );
  });

  it("diffs cached fingerprints and skips unchanged bots", () => {
    const botA = BotId.make("00000000-0000-4000-8000-000000000001");
    const botB = BotId.make("00000000-0000-4000-8000-000000000002");
    const cached = new Map<string, string>([[botA, "character:cloud:blue:solid"]]);

    const result = diffBotAvatarCache(
      [
        { id: botA, avatar: { kind: "character", shape: "cloud", color: "blue" } },
        { id: botB, avatar: { kind: "emoji", emoji: "📚", color: "#7c3aed" } },
      ],
      cached,
    );

    expect(result.activeBotIds).toEqual([botA, botB]);
    expect(result.toRender).toEqual([
      {
        id: botB,
        avatar: { kind: "emoji", emoji: "📚", color: "#7c3aed" },
        fingerprint: "emoji:📚:#7c3aed",
      },
    ]);
  });
});
