import { describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {
        clerk: { publishableKey: "pk_live_Y2xlcmsudDMuY29kZXMk", jwtTemplate: "t3-relay" },
        relay: { url: "https://relay.t3.codes" },
      },
    },
  },
}));

describe("Snow Code's T3 cloud switch", () => {
  it("ignores T3's public cloud values baked in from an old .env", () => {
    expect(resolveCloudPublicConfig()).toEqual({
      clerk: { publishableKey: null, jwtTemplate: null },
      relay: { url: null },
    });
    expect(hasCloudPublicConfig()).toBe(false);
  });
});
