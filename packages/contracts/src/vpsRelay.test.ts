import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  HostKeyPin,
  VPS_RELAY_AGENT_HOOKS_PATH,
  VPS_RELAY_AUTH_SCHEME,
  VPS_RELAY_CONTROL_PATH,
  VPS_RELAY_HOOK_PATH_PREFIX,
  VPS_RELAY_STREAM_PATH,
  VPS_RELAY_STREAM_PROTOCOL,
  VpsRelayControlMessage,
  VpsRelayHeldHooksPage,
  VpsRelayStreamAssignment,
} from "./vpsRelay.ts";

const decodeAssignmentLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(VpsRelayStreamAssignment),
);
const decodeControl = Schema.decodeUnknownSync(VpsRelayControlMessage);
const decodeHeldHooksPage = Schema.decodeUnknownSync(VpsRelayHeldHooksPage);
const isHostKeyPin = Schema.is(HostKeyPin);

describe("vps relay wire contract", () => {
  it("keeps the strings deployed relays and hosts must agree on", () => {
    expect([
      VPS_RELAY_AUTH_SCHEME,
      VPS_RELAY_CONTROL_PATH,
      VPS_RELAY_STREAM_PATH,
      VPS_RELAY_STREAM_PROTOCOL,
    ]).toEqual(["SnowRelay", "/v1/agent/control", "/v1/agent/stream", "snow-relay-stream/1"]);
    expect([VPS_RELAY_HOOK_PATH_PREFIX, VPS_RELAY_AGENT_HOOKS_PATH]).toEqual([
      "/v1/hooks/",
      "/v1/agent/hooks",
    ]);
  });

  it("decodes the assignment line a relay writes before the client's bytes", () => {
    const line = '{"streamId":"s1","serverName":"mini.relay.example.com","clientAddress":null}';
    expect(decodeAssignmentLine(line)).toEqual({
      streamId: "s1",
      serverName: "mini.relay.example.com",
      clientAddress: null,
    });
  });

  it("accepts demand only for a positive count", () => {
    expect(decodeControl({ type: "demand", count: 3 })).toEqual({ type: "demand", count: 3 });
    expect(() => decodeControl({ type: "demand", count: 0 })).toThrow();
  });

  it("accepts hooks-pending for a positive count and keeps demand unchanged", () => {
    expect(decodeControl({ type: "hooks-pending", count: 2 })).toEqual({
      type: "hooks-pending",
      count: 2,
    });
    expect(() => decodeControl({ type: "hooks-pending", count: 0 })).toThrow();
    expect(() => decodeControl({ type: "unknown", count: 1 })).toThrow();
  });

  it("decodes a page of held hooks with base64 bodies", () => {
    const page = {
      hooks: [
        {
          deliveryId: "d1",
          receivedAt: "2026-12-04T00:00:00.000Z",
          method: "POST",
          hookId: "a b",
          rawHookId: "a%20b",
          rawToken: "tok",
          query: "x=1",
          headers: { "content-type": "application/json" },
          bodyBase64: "e30=",
        },
      ],
    };
    expect(decodeHeldHooksPage(page)).toEqual(page);
  });

  it("accepts only sha256 pins of a 32-byte digest", () => {
    expect(isHostKeyPin(`sha256/${"A".repeat(43)}`)).toBe(true);
    expect(isHostKeyPin(`sha256/${"A".repeat(42)}`)).toBe(false);
    expect(isHostKeyPin(`sha1/${"A".repeat(43)}`)).toBe(false);
  });
});
