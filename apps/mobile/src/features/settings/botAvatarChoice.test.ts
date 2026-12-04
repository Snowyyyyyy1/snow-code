import { DEFAULT_BOT_AVATAR } from "@t3tools/client-runtime/bots";
import type { BotAvatar } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  botAvatarChoice,
  botAvatarProblem,
  chooseBotAvatarKind,
  chooseBotPicture,
  removeBotPicture,
} from "./botAvatarChoice";

const fox: BotAvatar = { kind: "emoji", emoji: "🦊", color: "#ef4444" };
const stored: BotAvatar = { kind: "image", assetId: "stored.png" };
const blob: BotAvatar = { kind: "character", shape: "blob", color: "mint" };

describe("botAvatarProblem", () => {
  it("requires an emoji only while the emoji kind is on screen", () => {
    const blank: BotAvatar = { kind: "emoji", emoji: "  ", color: "#ef4444" };
    expect(botAvatarProblem(botAvatarChoice(blank), blank)).toBe("emoji-required");
    expect(botAvatarProblem(botAvatarChoice(fox), fox)).toBeNull();
    const toPicture = chooseBotAvatarKind(botAvatarChoice(blank), blank, "image", null);
    expect(botAvatarProblem(toPicture.choice, toPicture.avatar)).toBe("picture-required");
  });

  it("requires a picture that has finished uploading", () => {
    const toPicture = chooseBotAvatarKind(botAvatarChoice(fox), fox, "image", null);
    expect(toPicture.avatar).toBe(fox);
    expect(botAvatarProblem(toPicture.choice, toPicture.avatar)).toBe("picture-required");
    const uploading = { ...toPicture.choice, uploading: true };
    expect(botAvatarProblem(uploading, toPicture.avatar)).toBe("picture-uploading");
    const uploaded = chooseBotPicture(uploading, toPicture.avatar, "pending-1", "file:///a.png");
    expect(uploaded.avatar).toEqual({ kind: "image", assetId: "pending-1" });
    expect(botAvatarProblem(uploaded.choice, uploaded.avatar)).toBeNull();
  });

  it("accepts a character", () => {
    expect(botAvatarProblem(botAvatarChoice(blob), blob)).toBeNull();
  });
});

describe("chooseBotAvatarKind", () => {
  it("restores each kind's last value when switching back", () => {
    const toCharacter = chooseBotAvatarKind(botAvatarChoice(stored), stored, "character", blob);
    expect(toCharacter.avatar).toEqual(blob);
    const toEmoji = chooseBotAvatarKind(toCharacter.choice, toCharacter.avatar, "emoji", blob);
    expect(toEmoji.avatar).toEqual(DEFAULT_BOT_AVATAR);
    const back = chooseBotAvatarKind(toEmoji.choice, toEmoji.avatar, "image", blob);
    expect(back.avatar).toEqual(stored);
  });

  it("keeps a picture that finishes uploading after the user picked another kind", () => {
    const toPicture = chooseBotAvatarKind(botAvatarChoice(fox), fox, "image", null);
    const toEmoji = chooseBotAvatarKind(toPicture.choice, toPicture.avatar, "emoji", null);
    const uploaded = chooseBotPicture(toEmoji.choice, toEmoji.avatar, "pending-1", "file:///a.png");
    expect(uploaded.avatar).toEqual(fox);
    const back = chooseBotAvatarKind(uploaded.choice, uploaded.avatar, "image", null);
    expect(back.avatar).toEqual({ kind: "image", assetId: "pending-1" });
  });
});

describe("removeBotPicture", () => {
  it("goes back to the last emoji and forgets the picture", () => {
    const toPicture = chooseBotAvatarKind(botAvatarChoice(fox), fox, "image", null);
    const uploaded = chooseBotPicture(toPicture.choice, toPicture.avatar, "pending-1", "file:///a");
    const removed = removeBotPicture(uploaded.choice);
    expect(removed.avatar).toEqual(fox);
    expect(removed.choice).toMatchObject({ kind: "emoji", picture: null, previewUri: null });
    expect(botAvatarProblem(removed.choice, removed.avatar)).toBeNull();
  });

  it("falls back to the default emoji for a bot that only had a picture", () => {
    const removed = removeBotPicture(botAvatarChoice(stored));
    expect(removed.avatar).toEqual(DEFAULT_BOT_AVATAR);
  });
});
