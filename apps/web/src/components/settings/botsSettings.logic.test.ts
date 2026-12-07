import { describe, expect, it } from "vite-plus/test";

import { parseTelegramOwnerIds } from "./botsSettings.logic";

describe("parseTelegramOwnerIds", () => {
  it("parses comma- and whitespace-separated positive integers without duplicates", () => {
    expect(parseTelegramOwnerIds("12345, 67890\n12345  42")).toEqual({
      ids: [12345, 67890, 42],
      invalid: [],
    });
  });

  it("reports invalid tokens", () => {
    expect(parseTelegramOwnerIds("123, abc, 0, -5")).toEqual({
      ids: [123],
      invalid: ["abc", "0", "-5"],
    });
  });
});
