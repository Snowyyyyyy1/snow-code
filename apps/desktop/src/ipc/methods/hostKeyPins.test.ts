// oxlint-disable effecttsgo/node-builtin-import -- The fixture's X.509 public key defines its expected pin.
import * as NodeCrypto from "node:crypto";
import { HostKeyPin } from "@t3tools/contracts";
import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import { makeHostKeyPins } from "./hostKeyPins.ts";

const certificate = `-----BEGIN CERTIFICATE-----
MIIBezCCASCgAwIBAgIUEdOrHkLDQc8de9dUJ/YuRtY8uZEwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIwNDE0NDAwMVoYDzIxMjYxMTEw
MTQ0MDAxWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAARyIu8keDAoW4otww5/QYWIIJ/+Lb53Zp106in/Lx4AlFyYjP/eKsdA
gN7e5Jm21asQ2izFvX3ycTf8fZNgJwfXo04wTDAdBgNVHQ4EFgQUZ1I9e76QsF8h
SCLrA17rv5IBR5UwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhv
c3SHBH8AAAEwCgYIKoZIzj0EAwIDSQAwRgIhAKZApMMwawIzPG+Efp/TqSLzXK6Z
Bn2DUi7VjSrhLMihAiEAg4IjLw3PPNVoWXrWsfFU06WuMkBB+sU0k9bZcG3khqQ=
-----END CERTIFICATE-----`;
const pin = hostKeyPinFromSpkiDer(
  new NodeCrypto.X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" }),
);
const otherPin = HostKeyPin.make(`sha256/${"A".repeat(43)}`);
const origin = "https://localhost:28443";

describe("saved desktop host key pins", () => {
  it("accepts only the pinned key and leaves other hosts to Chromium", () => {
    const pins = makeHostKeyPins();
    expect(pins.trust(origin, pin)).toBe("trusted");
    expect(pins.verify("localhost", certificate).result).toBe(0);
    expect(pins.verify("other.test", certificate).result).toBe(-3);
    expect(pins.permits("http://localhost/path")).toBe(false);
    expect(pins.permits("wss://localhost:28443/ws")).toBe(true);
    const refused = makeHostKeyPins();
    refused.trust(origin, otherPin);
    expect(refused.verify("localhost", certificate)).toMatchObject({
      result: -2,
      mismatches: [{ origin, hostKeyPin: otherPin, presentedKeyPin: pin }],
    });
    expect(refused.trust(origin, otherPin)).toBe("mismatch");
    refused.recheck();
    expect(refused.verify("localhost", "invalid certificate").result).toBe(-2);
  });

  it("requires restart on changed or previously verified pins and rejects port conflicts", () => {
    const pins = makeHostKeyPins();
    pins.trust(origin, pin);
    expect(pins.trust("https://localhost:443", otherPin)).toBe("hostname-conflict");
    expect(pins.trust(origin, otherPin)).toBe("restart-required");
    expect(pins.permits(`${origin}/api`)).toBe(false);
    expect(pins.verify("localhost", certificate).result).toBe(-2);
    const used = makeHostKeyPins();
    used.verify("localhost", certificate);
    expect(used.trust(origin, pin)).toBe("restart-required");
  });
});
