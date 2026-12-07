import { describe, expect, it } from "vite-plus/test";

import { departedCardNotice } from "./threadHandoffCard.logic";

describe("departedCardNotice", () => {
  const bot = { botMove: true, pairing: false } as const;

  it("reads as connecting while a bot's home is away for less than 15 seconds", () => {
    expect(departedCardNotice({ ...bot, reach: "connecting", waitedOut: false })).toBe(
      "connecting",
    );
  });

  it("reads as offline once a bot's home stays away for 15 seconds", () => {
    expect(departedCardNotice({ ...bot, reach: "connecting", waitedOut: true })).toBe("offline");
  });

  it("reads as offline at once when a bot's home cannot be connected at all", () => {
    expect(departedCardNotice({ ...bot, reach: "unreachable", waitedOut: false })).toBe("offline");
  });

  it("says where the thread continues once a bot's home is connected", () => {
    expect(departedCardNotice({ ...bot, reach: "connected", waitedOut: true })).toBe("continues");
  });

  it("reads as connecting while this device pairs with the machine", () => {
    expect(
      departedCardNotice({ ...bot, pairing: true, reach: "unreachable", waitedOut: true }),
    ).toBe("connecting");
  });

  it("never calls a moved project thread's machine offline", () => {
    expect(
      departedCardNotice({ botMove: false, pairing: false, reach: "unreachable", waitedOut: true }),
    ).toBe("continues");
  });
});
