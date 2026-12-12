// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- plain Node HTTP on the relay name, outside Effect.
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";

import {
  VPS_RELAY_AGENT_HOOKS_PATH,
  VPS_RELAY_AUTH_SCHEME,
  VPS_RELAY_HOOK_PATH_PREFIX,
  type VpsRelayHeldHook,
  type VpsRelayHeldHooksPage,
} from "@t3tools/contracts";

import { HookInbox, type HeldHook } from "./hookInbox.ts";
import type { RelayLogEvent } from "./relay.ts";

const HOOK_BODY_MAX_BYTES = 1_048_576;
const HOOK_RATE_WINDOW_MS = 60_000;
const HOOK_RATE_PER_HOOK = 60;
const HOOK_RATE_PER_HOST = 600;
const PULL_DEFAULT_LIMIT = 20;
const PULL_MAX_LIMIT = 20;
const MAINTENANCE_INTERVAL_MS = 60_000;

const INGRESS_METHODS = new Set(["GET", "POST", "PUT", "PATCH"]);
const ACK_PATH = /^\/v1\/agent\/hooks\/([^/]+)\/ack$/;

// Relay-owned headers and transport headers never reach a host. Signature headers pass through.
const DROPPED_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "upgrade",
  "content-length",
  "cookie",
  "x-real-ip",
  "x-t3-relay-delivery",
  "x-t3-relay-delivery-id",
  "x-t3-relay-received-at",
  "traceparent",
  "tracestate",
  "b3",
]);
const DROPPED_HEADER_PREFIXES = ["proxy-", "cf-", "x-forwarded-", "x-b3-"];

export interface HookRoutesOptions {
  readonly databaseFile: string;
  /** Webhooks for any other host name get 404. */
  readonly hostNames: ReadonlySet<string>;
  /** Returns the host an agent request authenticates as, or null after logging the refusal. */
  readonly authorize: (request: NodeHttp.IncomingMessage) => string | null;
  /** Tells an online host that `count` webhooks wait. Offline hosts pull when they reconnect. */
  readonly notifyPending: (hostName: string, count: number) => void;
  readonly log: (event: RelayLogEvent) => void;
}

export interface HookRoutes {
  readonly handle: (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => void;
  readonly pendingCount: (hostName: string) => number;
  readonly close: () => void;
}

interface FixedWindow {
  readonly startMs: number;
  count: number;
}

/** Counts requests per key in fixed windows. Memory is bounded by the keys seen in one window. */
const createRateLimiter = (limit: number) => {
  const windows = new Map<string, FixedWindow>();
  return {
    allow: (key: string, nowMs: number): boolean => {
      const window = windows.get(key);
      if (!window || nowMs - window.startMs >= HOOK_RATE_WINDOW_MS) {
        windows.set(key, { startMs: nowMs, count: 1 });
        return true;
      }
      if (window.count >= limit) return false;
      window.count += 1;
      return true;
    },
    sweep: (nowMs: number) => {
      for (const [key, window] of windows) {
        if (nowMs - window.startMs >= HOOK_RATE_WINDOW_MS) windows.delete(key);
      }
    },
  };
};

const parseHookPath = (url: string) => {
  const queryAt = url.indexOf("?");
  const path = queryAt < 0 ? url : url.slice(0, queryAt);
  const query = queryAt < 0 ? "" : url.slice(queryAt + 1);
  const segments = path.split("/");
  if (segments.length !== 6 || segments[1] !== "v1" || segments[2] !== "hooks") return null;
  const [, , , hostName, rawHookId, rawToken] = segments as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (!hostName || !rawHookId || !rawToken) return null;
  try {
    return {
      hostName,
      rawHookId,
      rawToken,
      hookId: decodeURIComponent(rawHookId),
      token: decodeURIComponent(rawToken),
      query,
    };
  } catch {
    return null;
  }
};

/** Keeps webhook signatures and content headers; drops transport, proxy, trace and relay headers. */
const sanitizeHeaders = (headers: NodeHttp.IncomingHttpHeaders): Record<string, string> => {
  const nominated = new Set(
    (headers.connection ?? "")
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name.length > 0),
  );
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (
      DROPPED_HEADERS.has(lower) ||
      nominated.has(lower) ||
      DROPPED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))
    ) {
      continue;
    }
    result[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  return result;
};

/** Budget per decoded hook and token, so spellings of one URL share it and a minted token starts fresh. */
const hookBudgetKey = (hostName: string, hookId: string, token: string) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([hostName, hookId, token]))
    .digest("hex");

/** Resolves when the body ends, or with null once it passes the cap. The request is not read past that point. */
const readBody = (request: NodeHttp.IncomingMessage, limit: number) =>
  new Promise<Uint8Array | null>((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        request.off("data", onData);
        resolve(null);
        return;
      }
      chunks.push(chunk);
    };
    request.on("data", onData);
    request.once("end", () => resolve(Buffer.concat(chunks)));
    request.once("error", reject);
  });

const sendJson = (
  response: NodeHttp.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) => {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};

const sendUnauthorized = (response: NodeHttp.ServerResponse) =>
  sendJson(response, 401, { error: "unauthorized" }, { "www-authenticate": VPS_RELAY_AUTH_SCHEME });

const toWireHook = (hook: HeldHook): VpsRelayHeldHook => ({
  deliveryId: hook.deliveryId,
  receivedAt: new Date(hook.receivedAtMs).toISOString(),
  method: hook.method,
  hookId: hook.hookId,
  rawHookId: hook.rawHookId,
  rawToken: hook.rawToken,
  query: hook.query,
  headers: hook.headers,
  bodyBase64: Buffer.from(hook.body).toString("base64"),
});

const parsePullLimit = (url: string): number | null => {
  const raw = new URL(url, "https://relay.invalid").searchParams.get("limit");
  if (raw === null) return PULL_DEFAULT_LIMIT;
  if (!/^[0-9]+$/.test(raw)) return null;
  const limit = Number(raw);
  return limit >= 1 && limit <= PULL_MAX_LIMIT ? limit : null;
};

export const createHookRoutes = (options: HookRoutesOptions): HookRoutes => {
  const inbox = new HookInbox(options.databaseFile);
  const hostLimiter = createRateLimiter(HOOK_RATE_PER_HOST);
  const hookLimiter = createRateLimiter(HOOK_RATE_PER_HOOK);
  const { log } = options;

  const ingress = async (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    url: string,
  ) => {
    const method = request.method ?? "";
    if (!INGRESS_METHODS.has(method)) {
      return sendJson(
        response,
        405,
        { error: "method_not_allowed" },
        { allow: "GET, POST, PUT, PATCH" },
      );
    }
    const parsed = parseHookPath(url);
    if (!parsed || !options.hostNames.has(parsed.hostName)) {
      return sendJson(response, 404, { error: "not_found" });
    }
    const nowMs = Date.now();
    // Budgets apply only after the host is known, so unknown names cannot grow the maps.
    const allowed =
      hostLimiter.allow(parsed.hostName, nowMs) &&
      hookLimiter.allow(hookBudgetKey(parsed.hostName, parsed.hookId, parsed.token), nowMs);
    if (!allowed) {
      log({ ev: "hook-rate-limited", host: parsed.hostName });
      return sendJson(response, 429, { error: "rate_limited" }, { "retry-after": "60" });
    }
    const declaredLength = Number(request.headers["content-length"] ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > HOOK_BODY_MAX_BYTES) {
      return sendJson(response, 413, { error: "payload_too_large" }, { connection: "close" });
    }
    const body = await readBody(request, HOOK_BODY_MAX_BYTES);
    if (body === null) {
      return sendJson(response, 413, { error: "payload_too_large" }, { connection: "close" });
    }

    const deliveryId = NodeCrypto.randomUUID();
    const result = inbox.store(
      {
        deliveryId,
        hostName: parsed.hostName,
        receivedAtMs: nowMs,
        method,
        hookId: parsed.hookId,
        rawHookId: parsed.rawHookId,
        rawToken: parsed.rawToken,
        query: parsed.query,
        headers: sanitizeHeaders(request.headers),
        body,
      },
      nowMs,
    );
    if (!result.stored) {
      log({ ev: "hook-refused", host: parsed.hostName, refusal: result.refusal });
      return sendJson(response, 503, { error: "inbox_full" });
    }
    log({
      ev: "hook-held",
      host: parsed.hostName,
      deliveryId,
      method,
      bytes: body.byteLength,
      pending: result.pending,
    });
    options.notifyPending(parsed.hostName, result.pending);
    return sendJson(response, 202, { queued: true, deliveryId });
  };

  const agentPull = (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    url: string,
  ) => {
    const hostName = options.authorize(request);
    if (hostName === null) return sendUnauthorized(response);
    if (request.method !== "GET") {
      return sendJson(response, 405, { error: "method_not_allowed" }, { allow: "GET" });
    }
    const limit = parsePullLimit(url);
    if (limit === null) return sendJson(response, 400, { error: "invalid_limit" });
    const hooks = inbox.pending(hostName, limit, Date.now());
    log({ ev: "hook-pull", host: hostName, count: hooks.length });
    const page: VpsRelayHeldHooksPage = { hooks: hooks.map(toWireHook) };
    return sendJson(response, 200, page);
  };

  const agentAck = (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    deliveryId: string,
  ) => {
    const hostName = options.authorize(request);
    if (hostName === null) return sendUnauthorized(response);
    if (request.method !== "POST") {
      return sendJson(response, 405, { error: "method_not_allowed" }, { allow: "POST" });
    }
    // Ack is idempotent: a repeat after a crash finds no row and still answers 204.
    inbox.ack(hostName, deliveryId);
    log({ ev: "hook-ack", host: hostName, deliveryId });
    response.writeHead(204).end();
  };

  const handle = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const url = request.url ?? "";
    const path = url.split("?", 1)[0] ?? "";
    const ackMatch = ACK_PATH.exec(path);
    const dispatch = async () => {
      if (path.startsWith(VPS_RELAY_HOOK_PATH_PREFIX)) return ingress(request, response, url);
      if (path === VPS_RELAY_AGENT_HOOKS_PATH) return agentPull(request, response, url);
      if (ackMatch) return agentAck(request, response, ackMatch[1]!);
      return sendJson(response, 404, { error: "not_found" });
    };
    dispatch().catch((error: unknown) => {
      // Log the error name only: messages can echo request data.
      log({ ev: "hook-error", name: error instanceof Error ? error.name : "unknown" });
      if (response.headersSent) response.destroy();
      else sendJson(response, 500, { error: "internal" });
    });
  };

  const maintenance = setInterval(() => {
    const nowMs = Date.now();
    const expired = inbox.expire(nowMs);
    if (expired > 0) log({ ev: "hook-expired", count: expired });
    hostLimiter.sweep(nowMs);
    hookLimiter.sweep(nowMs);
  }, MAINTENANCE_INTERVAL_MS);

  return {
    handle,
    pendingCount: (hostName) => inbox.pendingCount(hostName, Date.now()),
    close: () => {
      clearInterval(maintenance);
      inbox.close();
    },
  };
};
