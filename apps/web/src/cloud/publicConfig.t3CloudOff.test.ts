import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  hasCloudPublicConfig,
  relayTelemetryEnabled,
  resolveCloudPublicConfig,
  resolveRelayTracingConfig,
} from "./publicConfig.ts";

describe("Snow Code's upstream cloud switch", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("ignores upstream public cloud values baked in from an old .env", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.t3.codes$")}`);
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.t3.codes");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://relay.t3.codes/traces");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "old-dataset");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "old-token");

    expect(resolveCloudPublicConfig()).toEqual({
      clerkPublishableKey: null,
      clerkJwtTemplate: null,
      relayUrl: null,
      relayTracing: { tracesUrl: null, tracesDataset: null, tracesToken: null },
    });
    expect(hasCloudPublicConfig()).toBe(false);
    expect(relayTelemetryEnabled()).toBe(false);
    expect(resolveRelayTracingConfig()).toBeNull();
  });
});
