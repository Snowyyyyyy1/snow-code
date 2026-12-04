import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  HostKeyPin,
  VPS_RELAY_AUTH_SCHEME,
  VPS_RELAY_CONTROL_PATH,
  VPS_RELAY_STREAM_PATH,
  VPS_RELAY_STREAM_PROTOCOL,
  VpsRelayControlMessage,
  VpsRelayStreamAssignment,
} from "./vpsRelay.ts";

const decodeAssignmentLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(VpsRelayStreamAssignment),
);
const decodeControl = Schema.decodeUnknownSync(VpsRelayControlMessage);
const isHostKeyPin = Schema.is(HostKeyPin);

describe("vps relay wire contract", () => {
  it("keeps the strings deployed relays and hosts must agree on", () => {
    expect([
      VPS_RELAY_AUTH_SCHEME,
      VPS_RELAY_CONTROL_PATH,
      VPS_RELAY_STREAM_PATH,
      VPS_RELAY_STREAM_PROTOCOL,
    ]).toEqual(["SnowRelay", "/v1/agent/control", "/v1/agent/stream", "snow-relay-stream/1"]);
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

  it("accepts only sha256 pins of a 32-byte digest", () => {
    expect(isHostKeyPin(`sha256/${"A".repeat(43)}`)).toBe(true);
    expect(isHostKeyPin(`sha256/${"A".repeat(42)}`)).toBe(false);
    expect(isHostKeyPin(`sha1/${"A".repeat(43)}`)).toBe(false);
  });
});
