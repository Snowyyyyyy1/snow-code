// oxlint-disable effecttsgo/node-builtin-import -- the test verifies the ES256 signature with node:crypto.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import {
  APNS_PROVIDER_TOKEN_TTL_SECONDS,
  classifyApnsResponse,
  makeApnsAlertRequest,
  makeApnsLiveActivityRequest,
  makeApnsProviderTokenCache,
  signApnsProviderToken,
  type LiveActivityAggregateState,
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

  it("pins the action category, collapse id, and request id on the APNs request", () => {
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
        category: "T3_APPROVAL",
        collapseId: "req:req-1",
        requestId: "req-1",
      },
    });
    expect(request.headers["apns-push-type"]).toBe("alert");
    expect(request.headers["apns-priority"]).toBe("10");
    expect(request.headers["apns-collapse-id"]).toBe("req:req-1");
    expect(JSON.parse(request.body)).toEqual({
      aps: {
        alert: { title: "Fix the login bug", body: "Approval needed · Snow Code" },
        sound: "default",
        "thread-id": "env-1/thread-1",
        category: "T3_APPROVAL",
      },
      body: {
        environmentId: "env-1",
        threadId: "thread-1",
        deepLink: "/threads/env-1/thread-1",
        category: "T3_APPROVAL",
        collapseId: "req:req-1",
        requestId: "req-1",
      },
    });
  });

  it("sends a retire as a silent background push carrying the collapse id", () => {
    const request = makeApnsAlertRequest({
      deviceToken: "ab".repeat(32),
      bundleId: "moe.snw.snowcode",
      providerToken: "provider-token",
      alert: {
        title: "",
        body: "",
        environmentId: "env-1",
        threadId: "thread-1",
        deepLink: "/threads/env-1/thread-1",
        collapseId: "req:req-1",
        retire: true,
      },
    });
    expect(request.headers["apns-push-type"]).toBe("background");
    expect(request.headers["apns-priority"]).toBe("5");
    expect(request.headers["apns-collapse-id"]).toBe("req:req-1");
    expect(JSON.parse(request.body)).toEqual({
      aps: { "content-available": 1 },
      body: {
        environmentId: "env-1",
        threadId: "thread-1",
        deepLink: "/threads/env-1/thread-1",
        retire: true,
        collapseId: "req:req-1",
      },
    });
  });

  it("ignores retire without a collapse id and sends a normal alert", () => {
    const request = makeApnsAlertRequest({
      deviceToken: "ab".repeat(32),
      bundleId: "moe.snw.snowcode",
      providerToken: "provider-token",
      alert: {
        title: "Done",
        body: "Agent finished",
        environmentId: "env-1",
        threadId: "thread-1",
        deepLink: "/threads/env-1/thread-1",
        retire: true,
      },
    });
    expect(request.headers["apns-push-type"]).toBe("alert");
    expect(request.headers["apns-collapse-id"]).toBeUndefined();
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

const sampleAggregate = (
  overrides: Partial<LiveActivityAggregateState> = {},
): LiveActivityAggregateState => ({
  title: "Snow Code",
  subtitle: "Agent work in progress",
  activeCount: 1,
  updatedAt: "2026-12-08T00:00:00.000Z",
  activities: [
    {
      environmentId: "env-mbp",
      threadId: "thread-1",
      projectTitle: "Snow Code",
      threadTitle: "Fix Live Activity",
      modelTitle: "claude-opus",
      phase: "running",
      status: "Working",
      updatedAt: "2026-12-08T00:00:00.000Z",
      deepLink: "/threads/env-mbp/thread-1",
    },
  ],
  ...overrides,
});

describe("APNs Live Activity request", () => {
  it("builds start, update, and end payloads matching expo-widgets LiveActivityAttributes", () => {
    const token = "cd".repeat(40);
    const start = makeApnsLiveActivityRequest({
      token,
      bundleId: "moe.snw.snowcode",
      providerToken: "provider-token",
      event: "start",
      nowEpochSeconds: 1_800_000_000,
      state: sampleAggregate(),
    });
    expect(start.path).toBe(`/3/device/${token}`);
    expect(start.headers).toEqual({
      authorization: "bearer provider-token",
      "apns-push-type": "liveactivity",
      "apns-priority": "10",
      "apns-topic": "moe.snw.snowcode.push-type.liveactivity",
      "content-type": "application/json",
    });
    const startBody = JSON.parse(start.body) as { aps: Record<string, unknown> };
    expect(startBody.aps.event).toBe("start");
    expect(startBody.aps["attributes-type"]).toBe("LiveActivityAttributes");
    expect(startBody.aps.attributes).toEqual({});
    expect(startBody.aps["stale-date"]).toBe(1_800_000_600);
    expect(startBody.aps.alert).toEqual({
      title: "Snow Code",
      body: "Fix Live Activity · Snow Code",
    });
    expect(startBody.aps["content-state"]).toEqual({
      name: "AgentActivity",
      props: JSON.stringify(sampleAggregate()),
    });

    const routineUpdate = makeApnsLiveActivityRequest({
      token,
      bundleId: "moe.snw.snowcode",
      providerToken: "provider-token",
      event: "update",
      nowEpochSeconds: 1_800_000_010,
      state: sampleAggregate(),
    });
    expect(routineUpdate.headers["apns-priority"]).toBe("5");
    expect(
      (JSON.parse(routineUpdate.body) as { aps: Record<string, unknown> }).aps.alert,
    ).toBeUndefined();

    const urgentUpdate = makeApnsLiveActivityRequest({
      token,
      bundleId: "moe.snw.snowcode",
      providerToken: "provider-token",
      event: "update",
      nowEpochSeconds: 1_800_000_020,
      state: sampleAggregate({
        activities: [
          {
            ...sampleAggregate().activities[0]!,
            phase: "waiting_for_approval",
            status: "Approval",
          },
        ],
      }),
    });
    expect(urgentUpdate.headers["apns-priority"]).toBe("10");

    const endWithState = makeApnsLiveActivityRequest({
      token,
      bundleId: "moe.snw.snowcode",
      providerToken: "provider-token",
      event: "end",
      nowEpochSeconds: 1_800_000_030,
      state: sampleAggregate({ activeCount: 0, subtitle: "Agent work completed" }),
    });
    const endBody = JSON.parse(endWithState.body) as { aps: Record<string, unknown> };
    expect(endBody.aps.event).toBe("end");
    expect(endBody.aps["dismissal-date"]).toBe(1_800_000_330);
    expect(endBody.aps["content-state"]).toBeDefined();
    expect(endBody.aps.alert).toBeUndefined();

    const contentlessEnd = makeApnsLiveActivityRequest({
      token,
      bundleId: "moe.snw.snowcode",
      providerToken: "provider-token",
      event: "end",
      nowEpochSeconds: 1_800_000_040,
      state: null,
    });
    const contentlessBody = JSON.parse(contentlessEnd.body) as { aps: Record<string, unknown> };
    expect(contentlessBody.aps["dismissal-date"]).toBe(1_800_000_055);
    expect(contentlessBody.aps["content-state"]).toBeUndefined();
  });

  it("fits oversized multibyte Live Activity payloads within the 4 KB APNs limit", () => {
    const longRow = (index: number) => ({
      environmentId: `env-${index}`,
      threadId: `thread-${index}`,
      projectTitle: "项目标题".repeat(80),
      threadTitle: "超长线程标题测试".repeat(80),
      modelTitle: "claude-opus-ultra-long".repeat(20),
      phase: "running" as const,
      status: "Working",
      updatedAt: "2026-12-08T00:00:00.000Z",
      deepLink: `/threads/env-${index}/thread-${index}`,
    });
    const request = makeApnsLiveActivityRequest({
      token: "ef".repeat(40),
      bundleId: "moe.snw.snowcode",
      providerToken: "provider-token",
      event: "update",
      nowEpochSeconds: 1_800_000_000,
      state: sampleAggregate({
        activeCount: 5,
        activities: [0, 1, 2, 3, 4].map(longRow),
      }),
    });
    expect(Buffer.byteLength(request.body, "utf8")).toBeLessThanOrEqual(4_096);
  });
});
