import { assert, describe, it } from "@effect/vitest";

import { splitTelegramText } from "./TelegramBotApi.ts";

describe("splitTelegramText", () => {
  it("keeps a message within the limit whole", () => {
    assert.deepStrictEqual(splitTelegramText("short", 10), ["short"]);
  });

  it("splits at the last line break, then the last space, before the limit", () => {
    assert.deepStrictEqual(splitTelegramText("aaaa\nbbbb cccc", 10), ["aaaa", "bbbb cccc"]);
    assert.deepStrictEqual(splitTelegramText("aaaa bbbb cccc", 10), ["aaaa bbbb", "cccc"]);
  });

  it("cuts unbroken text at the limit without splitting a surrogate pair", () => {
    const chunks = splitTelegramText(`${"a".repeat(9)}😀b`, 10);
    assert.deepStrictEqual(chunks, ["a".repeat(9), "😀b"]);
    assert.isTrue(chunks.every((chunk) => chunk.length <= 10));
  });
});
