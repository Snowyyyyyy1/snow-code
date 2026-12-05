import { describe, expect, it } from "@effect/vitest";

import { displayClientAddress } from "./relayRoute.ts";

describe("displayClientAddress", () => {
  it.each([
    ["203.0.113.7", undefined],
    ["8.8.8.8", "8.8.8.8"],
    ["::ffff:8.8.4.4", "8.8.4.4"],
    ["2606:4700:4700::1111", "2606:4700:4700::1111"],
    ["127.0.0.1", undefined],
    ["::1", undefined],
    ["192.168.1.20", undefined],
    ["10.0.0.5", undefined],
    ["100.100.1.1", undefined],
    ["fd7a:115c:a1e0::1", undefined],
    ["fe80::1", undefined],
    ["relay.example.com", undefined],
    ["", undefined],
    [null, undefined],
  ])("shows %s as %s", (claimed, shown) => {
    expect(displayClientAddress(claimed)).toBe(shown);
  });
});
