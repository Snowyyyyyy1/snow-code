import { assert, describe, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  BotAvatar,
  BotCreateInput,
  BotId,
  BotUpdateInput,
  botAvatarMaterial,
  botDispatchedTag,
  botIdFromThreadTags,
  botOwnerIdFromThreadTags,
  botThreadTag,
  dispatchedBotIdFromThreadTags,
  dispatchedThreadTags,
  privateBotExceedsRuntimeMode,
} from "./bots.ts";

const VALID_BOT_ID = "00000000-0000-4000-8000-000000000000";

describe("bot contracts", () => {
  const decodeCreate = Schema.decodeUnknownExit(BotCreateInput);
  const decodeUpdate = Schema.decodeUnknownExit(BotUpdateInput);

  it("rejects fields outside their limits", () => {
    assert.isTrue(Exit.isSuccess(decodeCreate({ displayName: "  Scout  " })));
    for (const input of [
      { displayName: "" },
      { displayName: "x".repeat(65) },
      { displayName: "Scout", persona: "x".repeat(12_001) },
      { displayName: "Scout", rules: "x".repeat(12_001) },
      { displayName: "Scout", avatar: { kind: "emoji", emoji: "🤖", color: "red" } },
      { displayName: "Scout", toolPermissions: { shell: "sometimes" } },
    ]) {
      assert.isTrue(Exit.isFailure(decodeCreate(input)), JSON.stringify(input).slice(0, 80));
    }
  });

  it("only accepts uuid bot ids, which are safe directory names", () => {
    assert.isTrue(Exit.isSuccess(decodeUpdate({ id: VALID_BOT_ID })));
    for (const id of ["../escape", "bot", ""]) {
      assert.isTrue(Exit.isFailure(decodeUpdate({ id })), id);
    }
  });

  it("keeps only a private bot's threads at auto or lower", () => {
    assert.isTrue(privateBotExceedsRuntimeMode({ private: true }, "full-access"));
    assert.isFalse(privateBotExceedsRuntimeMode({ private: true }, "auto"));
    assert.isFalse(privateBotExceedsRuntimeMode({ private: false }, "full-access"));
  });

  it("draws a character solid unless it names a material this client knows", () => {
    const decode = Schema.decodeUnknownSync(BotAvatar);
    const materialOf = (avatar: unknown) => {
      const decoded = decode(avatar);
      return decoded.kind === "character" ? botAvatarMaterial(decoded) : null;
    };
    const look = { kind: "character", shape: "blob", color: "blue" };
    assert.strictEqual(materialOf(look), "solid");
    assert.strictEqual(materialOf({ ...look, material: "braille" }), "braille");
    assert.strictEqual(materialOf({ ...look, material: "hologram" }), "solid");
  });

  it("separates bot identity tags from dispatched ownership tags", () => {
    const first = BotId.make(VALID_BOT_ID);
    const second = BotId.make("00000000-0000-4000-8000-000000000002");

    assert.strictEqual(botIdFromThreadTags([botThreadTag(first)]), first);
    assert.isUndefined(botIdFromThreadTags([botDispatchedTag(first)]));
    assert.strictEqual(dispatchedBotIdFromThreadTags([botDispatchedTag(first)]), first);
    assert.isUndefined(dispatchedBotIdFromThreadTags([botThreadTag(first)]));

    assert.strictEqual(botOwnerIdFromThreadTags([botThreadTag(first)]), first);
    assert.strictEqual(botOwnerIdFromThreadTags([botDispatchedTag(first)]), first);
    assert.strictEqual(
      botOwnerIdFromThreadTags([botDispatchedTag(first), botThreadTag(second)]),
      second,
    );
    assert.isUndefined(botOwnerIdFromThreadTags(["bot:not-a-uuid", "bot-dispatched:nope"]));

    assert.deepEqual(dispatchedThreadTags(["private", botThreadTag(first)]), [
      botDispatchedTag(first),
    ]);
    assert.deepEqual(dispatchedThreadTags(["pinned", botDispatchedTag(first)]), [
      botDispatchedTag(first),
    ]);
    assert.deepEqual(dispatchedThreadTags(["pinned", "bot:not-a-uuid"]), []);
    assert.deepEqual(dispatchedThreadTags(undefined), []);
  });
});
