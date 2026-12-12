// oxlint-disable effecttsgo/node-builtin-import -- the test serves the handler over a real node:http server.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import {
  PUSH_GATEWAY_ALERTS_PATH,
  PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH,
  PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH,
  type PushGatewayAlertRequest,
  type PushGatewayLiveActivityThreadState,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { ApnsRequest, ApnsResponse, LiveActivityAggregateState } from "./apns.ts";
import { parseGatewayConfig, sha256 } from "./config.ts";
import { createGatewayHandler, type DeviceGroups } from "./gateway.ts";
import type { LiveActivityTtlConfig } from "./liveActivity.ts";

const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const apnsKey = {
  teamId: "TEAM123456",
  keyId: "KEY1234567",
  privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
};
const MBP_TOKEN = "mbp-token-0123456789abcdef";
const MINI_TOKEN = "mini-token-0123456789abcde";
const STRANGER_TOKEN = "stranger-token-0123456789ab";
const hosts = [
  { name: "mbp", group: "snowyy", tokenSha256: sha256(MBP_TOKEN) },
  { name: "mac-mini", group: "snowyy", tokenSha256: sha256(MINI_TOKEN) },
  { name: "stranger", group: "other", tokenSha256: sha256(STRANGER_TOKEN) },
];
const DEVICE = "ab".repeat(32);
const PUSH_TO_START_TOKEN = "11".repeat(40);
const UPDATE_TOKEN = "22".repeat(40);

const alertRequest = (
  overrides: Partial<PushGatewayAlertRequest> = {},
): PushGatewayAlertRequest => ({
  deviceToken: DEVICE,
  bundleId: "moe.snw.snowcode",
  apsEnvironment: "production",
  alert: {
    title: "Lumi",
    body: "Done.",
    environmentId: "env-1",
    threadId: "thread-1",
    deepLink: "/threads/env-1/thread-1",
  },
  ...overrides,
});

function memoryDeviceGroups(): DeviceGroups & { readonly entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    groupOf: (token) => entries.get(token),
    assign: (token, group) => void entries.set(token, group),
    release: (token) => void entries.delete(token),
  };
}

const servers: Array<NodeHttp.Server> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** One request over node:http; the body is parsed as JSON when there is one. */
function request(
  port: number,
  method: string,
  path: string,
  init: { readonly headers?: Record<string, string>; readonly body?: string } = {},
) {
  return new Promise<{ status: number; json: unknown }>((resolve, reject) => {
    const outgoing = NodeHttp.request(
      { host: "127.0.0.1", port, method, path, headers: init.headers ?? {} },
      (incoming) => {
        const chunks: Array<Buffer> = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: incoming.statusCode ?? 0, json: text ? JSON.parse(text) : null });
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end(init.body);
  });
}

/** APNs answers from a script keyed by origin; every request is recorded. */
async function startGateway(
  answer: (origin: string, req: ApnsRequest) => ApnsResponse,
  options: {
    readonly ttl?: LiveActivityTtlConfig;
    readonly hosts?: ReadonlyArray<{ name: string; group: string; tokenSha256: Buffer }>;
    readonly clockStartSeconds?: number;
  } = {},
) {
  let clockSeconds = options.clockStartSeconds ?? 1_800_000_000;
  const sent: Array<{ origin: string; request: ApnsRequest }> = [];
  const deviceGroups = memoryDeviceGroups();
  const handler = createGatewayHandler({
    apnsKey,
    bundleIds: new Set(["moe.snw.snowcode", "moe.snw.snowcode.preview"]),
    hosts: options.hosts ?? hosts,
    deviceGroups,
    ...(options.ttl ? { liveActivityTtl: options.ttl } : {}),
    apns: {
      send: (origin, req) => {
        sent.push({ origin, request: req });
        return Promise.resolve(answer(origin, req));
      },
    },
    log: () => {},
    nowSeconds: () => clockSeconds,
  });
  const server = NodeHttp.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  const postPath = (path: string, token: string, body: unknown) =>
    request(port, "POST", path, {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const post = (token: string, body: unknown) => postPath(PUSH_GATEWAY_ALERTS_PATH, token, body);
  return {
    sent,
    deviceGroups,
    post,
    postPath,
    port,
    sweepExpired: handler.sweepExpired,
    advanceSeconds: (seconds: number) => {
      clockSeconds += seconds;
    },
  };
}

describe("push gateway", () => {
  it("refuses a host it does not know and a topic it does not serve", async () => {
    const gateway = await startGateway(() => ({ status: 200, reason: null }));
    expect((await gateway.post("not-a-configured-token-123", alertRequest())).status).toBe(401);
    const otherApp = await gateway.post(MBP_TOKEN, alertRequest({ bundleId: "com.example.app" }));
    expect(otherApp.status).toBe(403);
    expect(gateway.sent).toHaveLength(0);
  });

  it("delivers, then keeps the phone inside the delivering host's group", async () => {
    const gateway = await startGateway(() => ({ status: 200, reason: null }));
    const delivered = await gateway.post(MBP_TOKEN, alertRequest());
    expect(delivered.json).toEqual({
      outcome: "delivered",
      apsEnvironment: "production",
      reason: null,
    });
    expect(gateway.sent[0]?.origin).toBe("https://api.push.apple.com");
    expect(gateway.sent[0]?.request.headers["apns-topic"]).toBe("moe.snw.snowcode");
    expect(gateway.deviceGroups.entries.get(DEVICE)).toBe("snowyy");

    const stranger = await gateway.post(STRANGER_TOKEN, alertRequest());
    expect(stranger.status).toBe(403);
    expect(gateway.sent).toHaveLength(1);
  });

  it("finds a development build's sandbox token by trying the other environment", async () => {
    const gateway = await startGateway((origin) =>
      origin.includes("sandbox")
        ? { status: 200, reason: null }
        : { status: 400, reason: "BadDeviceToken" },
    );
    const response = await gateway.post(MBP_TOKEN, alertRequest());
    expect(response.json).toEqual({
      outcome: "delivered",
      apsEnvironment: "sandbox",
      reason: null,
    });
  });

  it("tells the host to forget a dead token and frees the phone's group", async () => {
    const gateway = await startGateway(() => ({ status: 410, reason: "Unregistered" }));
    gateway.deviceGroups.assign(DEVICE, "snowyy");
    const response = await gateway.post(MBP_TOKEN, alertRequest());
    expect(response.json).toEqual({
      outcome: "unregister",
      apsEnvironment: "production",
      reason: "Unregistered",
    });
    expect(gateway.deviceGroups.entries.has(DEVICE)).toBe(false);
  });

  it("answers its health check without a token", async () => {
    const gateway = await startGateway(() => ({ status: 200, reason: null }));
    const health = await request(gateway.port, "GET", "/healthz");
    expect(health.status).toBe(200);
  });
});

const threadState = (
  overrides: Partial<PushGatewayLiveActivityThreadState> = {},
): PushGatewayLiveActivityThreadState => ({
  environmentId: "env-mbp",
  threadId: "thread-1",
  projectTitle: "Snow Code",
  threadTitle: "Build Live Activity",
  modelTitle: "claude-opus",
  phase: "running",
  headline: "Working",
  updatedAt: "2026-12-08T00:00:00.000Z",
  deepLink: "/threads/env-mbp/thread-1",
  ...overrides,
});

function parseLiveActivityProps(req: ApnsRequest | undefined): {
  readonly event: string;
  readonly props: LiveActivityAggregateState | null;
} {
  const parsed = JSON.parse(req?.body ?? "{}") as {
    aps: { event: string; "content-state"?: { name: string; props: string } };
  };
  return {
    event: parsed.aps.event,
    props: parsed.aps["content-state"]
      ? (JSON.parse(parsed.aps["content-state"].props) as LiveActivityAggregateState)
      : null,
  };
}

describe("push gateway live activities", () => {
  it("aggregates multi-host states across start, update, single-host idle, and all-idle end", async () => {
    const gateway = await startGateway(() => ({ status: 200, reason: null }));

    // 1. Register push-to-start token from MBP
    const reg = await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-1",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      pushToStartToken: PUSH_TO_START_TOKEN,
    });
    expect(reg.status).toBe(200);

    // Stranger host in another group cannot hijack iphone-1
    const hijack = await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, STRANGER_TOKEN, {
      deviceId: "iphone-1",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      pushToStartToken: "99".repeat(40),
    });
    expect(hijack.status).toBe(403);

    // 2. Single host active (MBP) -> sends APNs `start` via pushToStartToken
    const s1 = await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-mbp",
      state: threadState({ environmentId: "env-mbp", threadId: "thread-mbp", phase: "running" }),
    });
    expect(s1.json).toEqual({ activeCount: 1, delivered: 1 });
    expect(gateway.sent).toHaveLength(1);
    expect(gateway.sent[0]?.request.path).toBe(`/3/device/${PUSH_TO_START_TOKEN}`);
    expect(gateway.sent[0]?.request.headers["apns-topic"]).toBe(
      "moe.snw.snowcode.push-type.liveactivity",
    );
    expect(parseLiveActivityProps(gateway.sent[0]?.request).event).toBe("start");

    // 3. Phone hands back updateToken -> immediately receives current aggregate via `update`
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-1",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      activityId: "act-1",
      updateToken: UPDATE_TOKEN,
    });
    expect(gateway.sent).toHaveLength(2);
    expect(gateway.sent[1]?.request.path).toBe(`/3/device/${UPDATE_TOKEN}`);
    expect(parseLiveActivityProps(gateway.sent[1]?.request).event).toBe("update");

    // 4. Second host (Mac mini) becomes active with waiting_for_approval -> activeCount: 2, approval sorted first
    const s2 = await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MINI_TOKEN, {
      environmentId: "env-mini",
      threadId: "thread-mini",
      state: threadState({
        environmentId: "env-mini",
        threadId: "thread-mini",
        threadTitle: "Deploy gateway",
        phase: "waiting_for_approval",
        updatedAt: "2026-12-08T00:01:00.000Z",
      }),
    });
    expect(s2.json).toEqual({ activeCount: 2, delivered: 1 });
    const both = parseLiveActivityProps(gateway.sent[2]?.request);
    expect(both.event).toBe("update");
    expect(both.props?.activeCount).toBe(2);
    expect(both.props?.activities.map((row) => row.threadId)).toEqual([
      "thread-mini",
      "thread-mbp",
    ]);

    // 5. MBP becomes idle -> only Mac mini remains active (activeCount: 1)
    const s3 = await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-mbp",
      state: null,
    });
    expect(s3.json).toEqual({ activeCount: 1, delivered: 1 });
    expect(parseLiveActivityProps(gateway.sent[3]?.request).props?.activeCount).toBe(1);

    // 6. Mac mini completes -> sends terminal `update` and keeps updateToken for the 5m window
    const s4 = await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MINI_TOKEN, {
      environmentId: "env-mini",
      threadId: "thread-mini",
      state: threadState({
        environmentId: "env-mini",
        threadId: "thread-mini",
        phase: "completed",
        updatedAt: "2026-12-08T00:02:00.000Z",
      }),
    });
    expect(s4.json).toEqual({ activeCount: 0, delivered: 1 });
    const completed = parseLiveActivityProps(gateway.sent[4]?.request);
    expect(completed.event).toBe("update");
    expect(completed.props?.activeCount).toBe(0);
    expect(completed.props?.subtitle).toBe("Agent work completed");

    // 7. After the 5m terminal window expires, sweepExpired sends `end` and clears updateToken
    gateway.advanceSeconds(5 * 60 + 5);
    await gateway.sweepExpired();
    expect(gateway.sent).toHaveLength(6);
    const ended = parseLiveActivityProps(gateway.sent[5]?.request);
    expect(ended.event).toBe("end");
    expect(ended.props).toBeNull();
  });

  it("expires a silent host after its TTL and ends the Live Activity automatically", async () => {
    const gateway = await startGateway(() => ({ status: 200, reason: null }), {
      ttl: { runningStateTtlMs: 60_000, waitingStateTtlMs: 120_000, terminalStateTtlMs: 60_000 },
    });
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-ttl",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      activityId: "act-ttl",
      updateToken: UPDATE_TOKEN,
    });
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-mbp",
      state: threadState({ phase: "running" }),
    });
    expect(gateway.sent).toHaveLength(1);
    expect(parseLiveActivityProps(gateway.sent[0]?.request).event).toBe("update");

    // Advance past 60s running TTL as if MBP closed its lid and slept
    gateway.advanceSeconds(65);
    await gateway.sweepExpired();
    expect(gateway.sent).toHaveLength(2);
    const ended = parseLiveActivityProps(gateway.sent[1]?.request);
    expect(ended.event).toBe("end");
    expect(ended.props).toBeNull();
  });

  it("falls back from production to sandbox on BadDeviceToken for Live Activities", async () => {
    const gateway = await startGateway((origin) =>
      origin.includes("sandbox")
        ? { status: 200, reason: null }
        : { status: 400, reason: "BadDeviceToken" },
    );
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-dev",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      pushToStartToken: PUSH_TO_START_TOKEN,
    });
    const res = await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-1",
      state: threadState({ phase: "running" }),
    });
    expect(res.json).toEqual({ activeCount: 1, delivered: 1 });
    expect(gateway.sent.map((entry) => entry.origin)).toEqual([
      "https://api.push.apple.com",
      "https://api.sandbox.push.apple.com",
    ]);
  });

  it("defaults liveActivityDevicesFile beside deviceGroupsFile so read-only /etc configs stay writable", () => {
    const parsed = parseGatewayConfig(
      JSON.stringify({
        listen: { host: "127.0.0.1", port: 47830 },
        apns: { teamId: "TEAM123456", keyId: "KEY1234567", keyFile: "AuthKey.p8" },
        bundleIds: ["moe.snw.snowcode"],
        deviceGroupsFile: "/var/lib/push-gateway/device-groups.json",
        hosts: [{ name: "mbp", group: "snowyy", tokenSha256: sha256(MBP_TOKEN).toString("hex") }],
      }),
      "/etc/push-gateway",
      () => apnsKey.privateKeyPem,
    );
    expect(parsed.deviceGroupsFile).toBe("/var/lib/push-gateway/device-groups.json");
    expect(parsed.liveActivityDevicesFile).toBe("/var/lib/push-gateway/live-activity-devices.json");
  });

  it("sends push-to-start only once while locked without updateToken, and rearms after explicit clear or 30m idle", async () => {
    const gateway = await startGateway(() => ({ status: 200, reason: null }));
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-locked",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      pushToStartToken: PUSH_TO_START_TOKEN,
    });

    // First active state dispatches exactly one `start`.
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-1",
      state: threadState({ phase: "running" }),
    });
    expect(gateway.sent).toHaveLength(1);
    expect(parseLiveActivityProps(gateway.sent[0]?.request).event).toBe("start");

    // 5 minutes later with multiple state updates and a brief idle gap: still only 1 `start`.
    gateway.advanceSeconds(300);
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-1",
      state: threadState({ phase: "waiting_for_approval" }),
    });
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-1",
      state: null,
    });
    gateway.advanceSeconds(60);
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-2",
      state: threadState({ threadId: "thread-2", phase: "running" }),
    });
    expect(gateway.sent).toHaveLength(1);

    // Explicit clear from foreground app (`activityId: null, updateToken: null`) rearms `start`.
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-2",
      state: null,
    });
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-locked",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      activityId: null,
      updateToken: null,
    });
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-3",
      state: threadState({ threadId: "thread-3", phase: "running" }),
    });
    expect(gateway.sent).toHaveLength(2);
    expect(parseLiveActivityProps(gateway.sent[1]?.request).event).toBe("start");

    // Going completely idle for > 30 minutes also rearms `start` for a brand-new session.
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-3",
      state: null,
    });
    gateway.advanceSeconds(31 * 60);
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-4",
      state: threadState({ threadId: "thread-4", phase: "running" }),
    });
    expect(gateway.sent).toHaveLength(3);
    expect(parseLiveActivityProps(gateway.sent[2]?.request).event).toBe("start");
  });

  it("forwards optional botId into Live Activity aggregate rows", async () => {
    const gateway = await startGateway(() => ({ status: 200, reason: null }));
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-bot",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "sandbox",
      enabled: true,
      pushToStartToken: PUSH_TO_START_TOKEN,
    });
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-bot",
      state: threadState({
        threadId: "thread-bot",
        botId: "00000000-0000-4000-8000-000000000001",
        projectTitle: "Lumi",
        phase: "running",
      }),
    });
    const delivered = parseLiveActivityProps(gateway.sent[0]?.request);
    expect(delivered.props?.activities[0]?.botId).toBe("00000000-0000-4000-8000-000000000001");
    expect(delivered.props?.activities[0]?.projectTitle).toBe("Lumi");
  });

  it("serializes concurrent state reports per device so push-to-start fires only once", async () => {
    let releaseFirstApns!: () => void;
    const firstApnsGate = new Promise<void>((resolve) => {
      releaseFirstApns = resolve;
    });
    let callCount = 0;
    let clockSeconds = 1_800_000_000;
    const sent: Array<{ origin: string; request: ApnsRequest }> = [];
    const handler = createGatewayHandler({
      apnsKey,
      bundleIds: new Set(["moe.snw.snowcode"]),
      hosts,
      deviceGroups: memoryDeviceGroups(),
      apns: {
        send: async (origin, req) => {
          sent.push({ origin, request: req });
          callCount += 1;
          if (callCount === 1) await firstApnsGate;
          return { status: 200, reason: null };
        },
      },
      log: () => {},
      nowSeconds: () => clockSeconds,
    });
    const server = NodeHttp.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as NodeNet.AddressInfo;
    const postPath = (path: string, token: string, body: unknown) =>
      request(port, "POST", path, {
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    await postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-race",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      pushToStartToken: PUSH_TO_START_TOKEN,
    });

    const p1 = postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-1",
      state: threadState({ threadId: "thread-1", phase: "running" }),
    });
    const p2 = postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MINI_TOKEN, {
      environmentId: "env-mini",
      threadId: "thread-2",
      state: threadState({ environmentId: "env-mini", threadId: "thread-2", phase: "running" }),
    });
    releaseFirstApns();
    await Promise.all([p1, p2]);

    expect(sent).toHaveLength(1);
    expect(parseLiveActivityProps(sent[0]?.request).event).toBe("start");
  });

  it("ignores null updateToken during active sessions and reuses updateToken across terminal window", async () => {
    const gateway = await startGateway(() => ({ status: 200, reason: null }));
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-guard",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      pushToStartToken: PUSH_TO_START_TOKEN,
    });

    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-1",
      state: threadState({ phase: "running" }),
    });
    expect(gateway.sent).toHaveLength(1);
    expect(parseLiveActivityProps(gateway.sent[0]?.request).event).toBe("start");

    // Reconnects sending null updateToken (with or without activityId) must not fire a second start.
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-guard",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      activityId: null,
      updateToken: null,
    });
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-guard",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      activityId: "act-1",
      updateToken: null,
    });
    expect(gateway.sent).toHaveLength(1);

    // Native background reporter uploads updateToken -> receives `update`.
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-guard",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      activityId: "act-1",
      updateToken: UPDATE_TOKEN,
    });
    expect(gateway.sent).toHaveLength(2);
    expect(parseLiveActivityProps(gateway.sent[1]?.request).event).toBe("update");

    // A lagging JS sync with the same activityId and updateToken: null must not clobber updateToken.
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-guard",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      activityId: "act-1",
      updateToken: null,
    });

    // Task completes -> sends `update` (Done), keeps updateToken alive.
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-1",
      state: threadState({ phase: "completed", updatedAt: "2026-12-08T00:01:00.000Z" }),
    });
    expect(gateway.sent).toHaveLength(3);
    expect(parseLiveActivityProps(gateway.sent[2]?.request).event).toBe("update");

    // A new task starts 2 minutes later -> updates the same card instead of firing a second `start`.
    gateway.advanceSeconds(120);
    await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, MBP_TOKEN, {
      environmentId: "env-mbp",
      threadId: "thread-2",
      state: threadState({
        threadId: "thread-2",
        phase: "running",
        updatedAt: "2026-12-08T00:03:00.000Z",
      }),
    });
    expect(gateway.sent).toHaveLength(4);
    expect(gateway.sent[3]?.request.path).toBe(`/3/device/${UPDATE_TOKEN}`);
    expect(parseLiveActivityProps(gateway.sent[3]?.request).event).toBe("update");
  });

  it("issues scoped lad1 device tokens that allow only own device updates and expire or break on host token rotation", async () => {
    const gateway = await startGateway(() => ({ status: 200, reason: null }));

    const reg = await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, MBP_TOKEN, {
      deviceId: "iphone-scoped",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
      pushToStartToken: PUSH_TO_START_TOKEN,
    });
    expect(reg.status).toBe(200);
    const deviceToken = (reg.json as { ok: boolean; deviceToken?: string }).deviceToken;
    expect(deviceToken).toBeDefined();
    expect(deviceToken?.startsWith("lad1.")).toBe(true);

    // Legitimate self-update succeeds and does not mint a replacement token.
    const selfUpdate = await gateway.postPath(
      PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH,
      deviceToken!,
      {
        deviceId: "iphone-scoped",
        bundleId: "moe.snw.snowcode",
        apsEnvironment: "production",
        enabled: true,
        activityId: "act-scoped",
        updateToken: UPDATE_TOKEN,
      },
    );
    expect(selfUpdate.status).toBe(200);
    expect(selfUpdate.json).toEqual({ ok: true });

    // Refused on /v1/alerts and /v1/live-activities/state with 403.
    const alertAttempt = await gateway.post(deviceToken!, alertRequest());
    expect(alertAttempt.status).toBe(403);
    expect(gateway.sent).toHaveLength(0);

    const stateAttempt = await gateway.postPath(
      PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH,
      deviceToken!,
      {
        environmentId: "env-mbp",
        threadId: "thread-1",
        state: threadState({ phase: "running" }),
      },
    );
    expect(stateAttempt.status).toBe(403);

    // Refused when targeting another deviceId or bundleId with 403.
    const otherDevice = await gateway.postPath(
      PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH,
      deviceToken!,
      {
        deviceId: "iphone-other",
        bundleId: "moe.snw.snowcode",
        apsEnvironment: "production",
        enabled: true,
        updateToken: UPDATE_TOKEN,
      },
    );
    expect(otherDevice.status).toBe(403);

    const otherBundle = await gateway.postPath(
      PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH,
      deviceToken!,
      {
        deviceId: "iphone-scoped",
        bundleId: "moe.snw.snowcode.preview",
        apsEnvironment: "production",
        enabled: true,
        updateToken: UPDATE_TOKEN,
      },
    );
    expect(otherBundle.status).toBe(403);

    // Tampered token is rejected with 401.
    const tampered = `${deviceToken!.slice(0, -1)}${deviceToken!.endsWith("A") ? "B" : "A"}`;
    const tamperedRes = await gateway.postPath(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, tampered, {
      deviceId: "iphone-scoped",
      bundleId: "moe.snw.snowcode",
      apsEnvironment: "production",
      enabled: true,
    });
    expect(tamperedRes.status).toBe(401);

    // Rotating the host token invalidates previously issued deviceTokens immediately.
    const rotatedGateway = await startGateway(() => ({ status: 200, reason: null }), {
      hosts: [
        { name: "mbp", group: "snowyy", tokenSha256: sha256("mbp-rotated-token-9876543210") },
        { name: "mac-mini", group: "snowyy", tokenSha256: sha256(MINI_TOKEN) },
      ],
    });
    const afterRotate = await rotatedGateway.postPath(
      PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH,
      deviceToken!,
      {
        deviceId: "iphone-scoped",
        bundleId: "moe.snw.snowcode",
        apsEnvironment: "production",
        enabled: true,
      },
    );
    expect(afterRotate.status).toBe(401);

    // Expired deviceToken is rejected with 401.
    gateway.advanceSeconds(30 * 24 * 60 * 60 + 1);
    const expiredRes = await gateway.postPath(
      PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH,
      deviceToken!,
      {
        deviceId: "iphone-scoped",
        bundleId: "moe.snw.snowcode",
        apsEnvironment: "production",
        enabled: true,
      },
    );
    expect(expiredRes.status).toBe(401);
  });
});
