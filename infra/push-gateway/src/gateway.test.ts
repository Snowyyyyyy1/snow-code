// @effect-diagnostics nodeBuiltinImport:off - the test serves the handler over a real node:http server.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { PUSH_GATEWAY_ALERTS_PATH, type PushGatewayAlertRequest } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { ApnsAlertRequest, ApnsResponse } from "./apns.ts";
import { sha256 } from "./config.ts";
import { createGatewayHandler, type DeviceGroups } from "./gateway.ts";

const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const apnsKey = {
  teamId: "TEAM123456",
  keyId: "KEY1234567",
  privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
};
const MBP_TOKEN = "mbp-token-0123456789abcdef";
const STRANGER_TOKEN = "stranger-token-0123456789ab";
const hosts = [
  { name: "mbp", group: "snowyy", tokenSha256: sha256(MBP_TOKEN) },
  { name: "stranger", group: "other", tokenSha256: sha256(STRANGER_TOKEN) },
];
const DEVICE = "ab".repeat(32);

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
async function startGateway(answer: (origin: string) => ApnsResponse) {
  const sent: Array<{ origin: string; request: ApnsAlertRequest }> = [];
  const deviceGroups = memoryDeviceGroups();
  const server = NodeHttp.createServer(
    createGatewayHandler({
      apnsKey,
      bundleIds: new Set(["moe.snw.snowcode"]),
      hosts,
      deviceGroups,
      apns: {
        send: (origin, request) => {
          sent.push({ origin, request });
          return Promise.resolve(answer(origin));
        },
      },
      log: () => {},
      nowSeconds: () => 1_800_000_000,
    }),
  );
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  const post = (token: string, body: unknown) =>
    request(port, "POST", PUSH_GATEWAY_ALERTS_PATH, {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { sent, deviceGroups, post, port };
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
