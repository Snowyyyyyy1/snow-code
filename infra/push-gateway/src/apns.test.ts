// @effect-diagnostics nodeBuiltinImport:off - the test verifies the ES256 signature with node:crypto.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import {
  APNS_PROVIDER_TOKEN_TTL_SECONDS,
  classifyApnsResponse,
  makeApnsAlertRequest,
  makeApnsProviderTokenCache,
  signApnsProviderToken,
} from "./apns.ts";

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const key = {
  teamId: "TEAM123456",
  keyId: "KEY1234567",
  privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
};

const decodeSegment = (segment: string | undefined): unknown =>
  JSON.parse(Buffer.from(segment ?? "", "base64url").toString("utf8"));

describe("APNs provider token", () => {
  it("signs an ES256 JWT that the key's public half verifies", () => {
    const token = signApnsProviderToken(key, 1_800_000_000);
    const [header, claims, signature] = token.split(".");
    expect(decodeSegment(header)).toEqual({ alg: "ES256", kid: "KEY1234567" });
    expect(decodeSegment(claims)).toEqual({ iss: "TEAM123456", iat: 1_800_000_000 });
    // ES256 in a JWT is the raw 64-byte r||s pair, not DER.
    const rawSignature = Buffer.from(signature ?? "", "base64url");
    expect(rawSignature.byteLength).toBe(64);
    expect(
      NodeCrypto.verify(
        "sha256",
        Buffer.from(`${header}.${claims}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        rawSignature,
      ),
    ).toBe(true);
  });

  it("reuses a token inside its window and signs again after it or after invalidation", () => {
    const cache = makeApnsProviderTokenCache();
    const first = cache.get(key, 1_000);
    expect(cache.get(key, 1_000 + APNS_PROVIDER_TOKEN_TTL_SECONDS - 1)).toBe(first);
    const renewed = cache.get(key, 1_000 + APNS_PROVIDER_TOKEN_TTL_SECONDS);
    expect(renewed).not.toBe(first);
    cache.invalidate();
    expect(cache.get(key, 1_000 + APNS_PROVIDER_TOKEN_TTL_SECONDS)).not.toBe(renewed);
  });
});

describe("APNs alert request", () => {
  it("addresses the device token and carries the app's deep link payload", () => {
    const request = makeApnsAlertRequest({
      deviceToken: "ab".repeat(32),
      bundleId: "moe.snw.snowcode",
      providerToken: "provider-token",
      alert: {
        title: "Fix the login bug",
        body: "Approval needed · Snow Code",
        environmentId: "env-1",
        threadId: "thread-1",
        deepLink: "/threads/env-1/thread-1",
      },
    });
    expect(request.path).toBe(`/3/device/${"ab".repeat(32)}`);
    expect(request.headers).toEqual({
      authorization: "bearer provider-token",
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-topic": "moe.snw.snowcode",
      "content-type": "application/json",
    });
    expect(JSON.parse(request.body)).toEqual({
      aps: {
        alert: { title: "Fix the login bug", body: "Approval needed · Snow Code" },
        sound: "default",
        "thread-id": "env-1/thread-1",
      },
      body: { environmentId: "env-1", threadId: "thread-1", deepLink: "/threads/env-1/thread-1" },
    });
  });
});

describe("APNs response classification", () => {
  it("maps APNs statuses and reasons to what the sender does next", () => {
    expect(classifyApnsResponse({ status: 200, reason: null })).toBe("delivered");
    expect(classifyApnsResponse({ status: 410, reason: "Unregistered" })).toBe("unregister");
    expect(classifyApnsResponse({ status: 400, reason: "BadDeviceToken" })).toBe(
      "wrong-environment",
    );
    expect(classifyApnsResponse({ status: 400, reason: "DeviceTokenNotForTopic" })).toBe(
      "unregister",
    );
    expect(classifyApnsResponse({ status: 403, reason: "ExpiredProviderToken" })).toBe(
      "refresh-token",
    );
    expect(classifyApnsResponse({ status: 429, reason: "TooManyRequests" })).toBe("failed");
  });
});
