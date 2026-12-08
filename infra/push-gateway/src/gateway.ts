// @effect-diagnostics nodeBuiltinImport:off globalDate:off - plain Node HTTP serving hosts, outside Effect.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

import {
  PUSH_GATEWAY_ALERTS_PATH,
  PUSH_GATEWAY_HEALTH_PATH,
  PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH,
  PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH,
  PushGatewayAlertRequest,
  PushGatewayLiveActivityDeviceRequest,
  PushGatewayLiveActivityStateRequest,
  type DirectPushApsEnvironment,
  type PushGatewayAlertResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  apnsOrigin,
  classifyApnsResponse,
  makeApnsAlertRequest,
  makeApnsProviderTokenCache,
  otherApsEnvironment,
  type ApnsAuthKey,
  type ApnsOutcome,
  type ApnsRequest,
  type ApnsResponse,
} from "./apns.ts";
import type { ApnsClient } from "./apnsClient.ts";
import { sha256, type GatewayHost } from "./config.ts";
import {
  createLiveActivityHub,
  memoryLiveActivityDeviceStore,
  type LiveActivityDeviceStore,
  type LiveActivityTtlConfig,
} from "./liveActivity.ts";

// One alert or activity update is a few hundred bytes; anything far past that is not a Snow Code host.
const MAX_BODY_BYTES = 16 * 1024;

const decodeAlertRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(PushGatewayAlertRequest),
);
const decodeLiveActivityDeviceRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(PushGatewayLiveActivityDeviceRequest),
);
const decodeLiveActivityStateRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(PushGatewayLiveActivityStateRequest),
);

export type GatewayLogEvent = { readonly ev: string } & Record<string, unknown>;

/**
 * Which trust group owns each phone. A phone belongs to the group whose host first delivered to
 * it, so a host of another group can never push to it. The map lives in one JSON file.
 */
export interface DeviceGroups {
  readonly groupOf: (deviceToken: string) => string | undefined;
  readonly assign: (deviceToken: string, group: string) => void;
  readonly release: (deviceToken: string) => void;
}

export function fileDeviceGroups(path: string): DeviceGroups {
  const groups = new Map<string, string>();
  try {
    const stored: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    if (typeof stored === "object" && stored !== null) {
      for (const [token, group] of Object.entries(stored)) {
        if (typeof group === "string") groups.set(token, group);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const save = () => {
    const temporary = `${path}.${process.pid}.tmp`;
    NodeFS.writeFileSync(temporary, JSON.stringify(Object.fromEntries(groups)), { mode: 0o600 });
    NodeFS.renameSync(temporary, path);
  };
  return {
    groupOf: (deviceToken) => groups.get(deviceToken),
    assign: (deviceToken, group) => {
      if (groups.get(deviceToken) === group) return;
      groups.set(deviceToken, group);
      save();
    },
    release: (deviceToken) => {
      if (groups.delete(deviceToken)) save();
    },
  };
}

export interface GatewayOptions {
  readonly apnsKey: ApnsAuthKey;
  readonly bundleIds: ReadonlySet<string>;
  readonly hosts: ReadonlyArray<GatewayHost>;
  readonly deviceGroups: DeviceGroups;
  readonly liveActivityDevices?: LiveActivityDeviceStore;
  readonly liveActivityTtl?: LiveActivityTtlConfig;
  readonly apns: Pick<ApnsClient, "send">;
  readonly log: (event: GatewayLogEvent) => void;
  readonly nowSeconds?: () => number;
}

export type GatewayRequestHandler = ((
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
) => void) & {
  readonly sweepExpired: () => Promise<void>;
};

/** The host whose token this is, compared in constant time against every configured digest. */
function authenticate(
  hosts: ReadonlyArray<GatewayHost>,
  header: string | undefined,
): GatewayHost | null {
  const match = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header ?? "");
  if (!match?.[1]) return null;
  const digest = sha256(match[1]);
  let found: GatewayHost | null = null;
  for (const host of hosts) {
    if (NodeCrypto.timingSafeEqual(host.tokenSha256, digest)) found = host;
  }
  return found;
}

function readBody(request: NodeHttp.IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    request.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        resolve(null);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.once("error", reject);
  });
}

function sendJson(response: NodeHttp.ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

/** Logs never carry a whole device token: the prefix is enough to tell phones apart. */
const tokenTag = (deviceToken: string) => `${deviceToken.slice(0, 8)}…`;

export function createGatewayHandler(options: GatewayOptions): GatewayRequestHandler {
  const providerTokens = makeApnsProviderTokenCache();
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));

  const attemptApns = async (
    apsEnvironment: DirectPushApsEnvironment,
    buildRequest: (providerToken: string) => ApnsRequest,
  ): Promise<{ outcome: ApnsOutcome; response: ApnsResponse }> => {
    const response = await options.apns.send(
      apnsOrigin(apsEnvironment),
      buildRequest(providerTokens.get(options.apnsKey, nowSeconds())),
    );
    return { outcome: classifyApnsResponse(response), response };
  };

  /** Retries once with a fresh provider token, then once in the other APNs environment. */
  const deliverApns = async (
    initialEnvironment: DirectPushApsEnvironment,
    buildRequest: (providerToken: string) => ApnsRequest,
  ): Promise<PushGatewayAlertResult> => {
    let apsEnvironment = initialEnvironment;
    let result = await attemptApns(apsEnvironment, buildRequest);
    if (result.outcome === "refresh-token") {
      providerTokens.invalidate();
      result = await attemptApns(apsEnvironment, buildRequest);
    }
    if (result.outcome === "wrong-environment") {
      // A development-signed build gets sandbox tokens whatever its app variant says.
      apsEnvironment = otherApsEnvironment(apsEnvironment);
      result = await attemptApns(apsEnvironment, buildRequest);
    }
    const reason =
      result.response.reason ??
      (result.outcome === "delivered" ? null : `${result.response.status}`);
    switch (result.outcome) {
      case "delivered":
        return { outcome: "delivered", apsEnvironment, reason: null };
      case "unregister":
      case "wrong-environment":
        return { outcome: "unregister", apsEnvironment, reason };
      case "refresh-token":
      case "failed":
        return { outcome: "failed", apsEnvironment, reason };
    }
  };

  const deliver = (request: PushGatewayAlertRequest): Promise<PushGatewayAlertResult> =>
    deliverApns(request.apsEnvironment, (providerToken) =>
      makeApnsAlertRequest({
        deviceToken: request.deviceToken,
        bundleId: request.bundleId,
        providerToken,
        alert: request.alert,
      }),
    );

  const liveActivityHub = createLiveActivityHub({
    devices: options.liveActivityDevices ?? memoryLiveActivityDeviceStore(),
    deliverApns,
    nowSeconds,
    log: options.log,
    ...(options.liveActivityTtl ? { ttl: options.liveActivityTtl } : {}),
  });

  const handleLiveActivityDevice = async (
    host: GatewayHost,
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ) => {
    const body = await readBody(request);
    if (body === null) return sendJson(response, 413, { error: "too-large" });
    const decoded = decodeLiveActivityDeviceRequest(body);
    if (decoded._tag === "None") return sendJson(response, 400, { error: "bad-request" });
    const device = decoded.value;
    if (!options.bundleIds.has(device.bundleId)) {
      return sendJson(response, 403, { error: "unknown-bundle-id" });
    }
    const result = await liveActivityHub.registerDevice(host, device);
    if (!result.ok) {
      options.log({
        ev: "live-activity-device-refused",
        host: host.name,
        deviceId: device.deviceId,
      });
      return sendJson(response, 403, { error: result.error });
    }
    return sendJson(response, 200, { ok: true });
  };

  const handleLiveActivityState = async (
    host: GatewayHost,
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ) => {
    const body = await readBody(request);
    if (body === null) return sendJson(response, 413, { error: "too-large" });
    const decoded = decodeLiveActivityStateRequest(body);
    if (decoded._tag === "None") return sendJson(response, 400, { error: "bad-request" });
    const result = await liveActivityHub.reportThreadState(host, decoded.value);
    return sendJson(response, 200, result);
  };

  const handleAlert = async (
    host: GatewayHost,
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ) => {
    const body = await readBody(request);
    if (body === null) return sendJson(response, 413, { error: "too-large" });
    const decoded = decodeAlertRequest(body);
    if (decoded._tag === "None") return sendJson(response, 400, { error: "bad-request" });
    const alert = decoded.value;
    if (!options.bundleIds.has(alert.bundleId)) {
      return sendJson(response, 403, { error: "unknown-bundle-id" });
    }
    const deviceToken = alert.deviceToken.toLowerCase();
    const owner = options.deviceGroups.groupOf(deviceToken);
    if (owner !== undefined && owner !== host.group) {
      options.log({ ev: "alert-refused", host: host.name, device: tokenTag(deviceToken) });
      return sendJson(response, 403, { error: "device-in-another-group" });
    }
    let result: PushGatewayAlertResult;
    try {
      result = await deliver({ ...alert, deviceToken });
    } catch (error) {
      options.log({ ev: "apns-unreachable", host: host.name, error: String(error) });
      return sendJson(response, 502, { error: "apns-unreachable" });
    }
    if (result.outcome === "delivered") options.deviceGroups.assign(deviceToken, host.group);
    if (result.outcome === "unregister") options.deviceGroups.release(deviceToken);
    options.log({
      ev: "alert",
      host: host.name,
      group: host.group,
      device: tokenTag(deviceToken),
      outcome: result.outcome,
      apsEnvironment: result.apsEnvironment,
      reason: result.reason,
    });
    return sendJson(response, 200, result);
  };

  const handler = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse): void => {
    const path = (request.url ?? "").split("?")[0];
    if (request.method === "GET" && path === PUSH_GATEWAY_HEALTH_PATH) {
      return sendJson(response, 200, { ok: true });
    }
    const route =
      path === PUSH_GATEWAY_ALERTS_PATH
        ? handleAlert
        : path === PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH
          ? handleLiveActivityDevice
          : path === PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH
            ? handleLiveActivityState
            : null;
    if (route === null) return sendJson(response, 404, { error: "not-found" });
    if (request.method !== "POST") return sendJson(response, 405, { error: "method-not-allowed" });
    const host = authenticate(options.hosts, request.headers.authorization);
    if (host === null) return sendJson(response, 401, { error: "unauthorized" });
    route(host, request, response).catch((error: unknown) => {
      options.log({ ev: "handler-error", host: host.name, error: String(error) });
      if (!response.headersSent) sendJson(response, 500, { error: "internal" });
    });
  };
  return Object.assign(handler, { sweepExpired: liveActivityHub.sweepExpired });
}
