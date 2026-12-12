// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- intercepts raw NodeHttp requests before Effect router dispatch.
/**
 * [INPUT]: depends on relay route tags from ../vpsRelay/relayRoute.ts, the E2EE runtime from ./E2eeKeyStore.ts, and the socket gateway from ./e2eeSocketGateway.ts.
 * [OUTPUT]: provides attachE2eeHttpInterceptor, which checks every request and upgrade that arrives over the relay.
 * [POS]: runs before router dispatch. Over the relay it refuses plaintext requests and admits only the encrypted RPC socket, the preview tunnel, the socket gateway and the HTTP tunnel.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import * as NodeEvents from "node:events";
import type * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

import {
  deriveHttpRequestKeys,
  respondServerHandshake,
  type E2eeHandshakeRequest,
} from "@t3tools/shared/e2ee/handshake";
import {
  E2eeHttpChunkDecoder,
  encodeHttpChunk,
  parseE2eeHttpHeader,
  parseHttpHeaderJson,
  verifyE2eeHttpHeader,
  type E2eeHttpRequestHeader,
  type E2eeHttpResponseHeader,
} from "@t3tools/shared/e2ee/httpTunnel";
import {
  E2EE_HANDSHAKE_PATH,
  E2EE_HTTP_CONTENT_TYPE,
  E2EE_HTTP_HEADER,
  E2EE_HTTP_MAX_CHUNK_PLAINTEXT_BYTES,
  E2EE_HTTP_TUNNEL_PATH,
  E2EE_PREVIEW_PATH,
  E2EE_SOCKET_PATH,
  E2EE_WS_QUERY_PARAM,
  E2eeDirection,
  E2eeError,
  utf8ToBytes,
} from "@t3tools/shared/e2ee/protocol";

import {
  browserApiCorsAllowedHeaders,
  browserApiCorsAllowedMethods,
  browserApiCorsExposedHeaders,
} from "../httpCors.ts";
import { relayRouteOf } from "../vpsRelay/relayRoute.ts";
import type { E2eeHttpBridgeShape, E2eeInterceptorRuntime } from "./E2eeKeyStore.ts";
import { isGatewayInnerSocket, serveE2eeSocketGateway } from "./e2eeSocketGateway.ts";

export interface E2eeHttpInterceptorOptions {
  readonly devAllowedOrigins?: ReadonlySet<string>;
}

const E2EE_CORS_ALLOWED_METHODS = browserApiCorsAllowedMethods.join(", ");
const E2EE_CORS_ALLOWED_HEADERS = [...browserApiCorsAllowedHeaders, E2EE_HTTP_HEADER].join(", ");
const E2EE_CORS_EXPOSED_HEADERS = browserApiCorsExposedHeaders.join(", ");
const RESPONSE_PROXY_HIGH_WATER_MARK = E2EE_HTTP_MAX_CHUNK_PLAINTEXT_BYTES * 4;

const HANDSHAKE_MAX_BODY_BYTES = 8_192;
const HANDSHAKE_RATE_LIMIT_WINDOW_MS = 60_000;
const HANDSHAKE_RATE_LIMIT_MAX = 10;

const PLAINTEXT_RELAY_GET_WHITELIST = new Set(["/.well-known/t3/environment", "/healthz"]);

const syntheticRequestDeviceKeyIds = new WeakMap<NodeHttp.IncomingMessage, string>();

/**
 * Returns the authenticated E2EE `deviceKeyIdB64u` for a decrypted synthetic inner HTTP request.
 * Keyed by the IncomingMessage object reference so callers cannot spoof it via HTTP headers.
 */
export const e2eeDeviceKeyIdFromRequestSource = (source: unknown): string | undefined => {
  if (typeof source !== "object" || source === null) return undefined;
  return syntheticRequestDeviceKeyIds.get(source as NodeHttp.IncomingMessage);
};

const buildCorsHeaders = (
  req: NodeHttp.IncomingMessage,
  devAllowedOrigins?: ReadonlySet<string>,
): Record<string, string> => {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  if (origin !== undefined && devAllowedOrigins?.has(origin) === true) {
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-credentials": "true",
      "access-control-expose-headers": E2EE_CORS_EXPOSED_HEADERS,
      vary: "Origin",
    };
  }
  return {
    "access-control-allow-origin": "*",
    "access-control-expose-headers": E2EE_CORS_EXPOSED_HEADERS,
    ...(devAllowedOrigins !== undefined ? { vary: "Origin" } : {}),
  };
};

const writePreflight = (
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  devAllowedOrigins?: ReadonlySet<string>,
): void => {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(204, {
    ...buildCorsHeaders(req, devAllowedOrigins),
    "access-control-allow-methods": E2EE_CORS_ALLOWED_METHODS,
    "access-control-allow-headers": E2EE_CORS_ALLOWED_HEADERS,
    "access-control-max-age": "600",
  });
  res.end();
};

const writeJson = (
  res: NodeHttp.ServerResponse,
  status: number,
  body: Readonly<Record<string, unknown>>,
  extraHeaders?: Readonly<Record<string, string>>,
): void => {
  if (res.headersSent || res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    ...extraHeaders,
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.byteLength),
    "cache-control": "no-store",
  });
  res.end(payload);
};

const readBodyLimited = (req: NodeHttp.IncomingMessage, maxBytes: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    const onData = (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        cleanup();
        reject(new E2eeError("limit_exceeded", "Handshake request body too large."));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
  });

const createRateLimiter = () => {
  const buckets = new Map<string, Array<number>>();
  return (key: string, nowMs = Date.now()): boolean => {
    const cutoff = nowMs - HANDSHAKE_RATE_LIMIT_WINDOW_MS;
    const timestamps = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (timestamps.length >= HANDSHAKE_RATE_LIMIT_MAX) {
      buckets.set(key, timestamps);
      return false;
    }
    timestamps.push(nowMs);
    buckets.set(key, timestamps);
    if (buckets.size > 1_024) {
      for (const [k, list] of buckets) {
        if ((list[list.length - 1] ?? 0) <= cutoff) buckets.delete(k);
      }
    }
    return true;
  };
};

const toRawHeaders = (headers: NodeHttp.IncomingHttpHeaders): Array<string> => {
  const raw: Array<string> = [];
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        raw.push(key, entry);
      }
    } else if (typeof value === "string") {
      raw.push(key, value);
    }
  }
  return raw;
};

const normalizeHeaders = (
  headers: Readonly<Record<string, string | ReadonlyArray<string>>>,
): NodeHttp.IncomingHttpHeaders => {
  const normalized: Record<string, string | Array<string>> = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = Array.isArray(value) ? [...value] : (value as string);
  }
  return normalized;
};

const createSyntheticRequest = (
  outerReq: NodeHttp.IncomingMessage,
  innerHeader: E2eeHttpRequestHeader,
  deviceKeyIdB64u: string,
): { readonly req: NodeHttp.IncomingMessage; readonly bodyStream: NodeStream.PassThrough } => {
  const bodyStream = new NodeStream.PassThrough();
  const req = bodyStream as unknown as NodeHttp.IncomingMessage & {
    method: string;
    url: string;
    headers: NodeHttp.IncomingHttpHeaders;
    rawHeaders: Array<string>;
    httpVersion: string;
    httpVersionMajor: number;
    httpVersionMinor: number;
    socket: NodeHttp.IncomingMessage["socket"];
    connection: NodeHttp.IncomingMessage["socket"];
    complete: boolean;
    aborted: boolean;
    trailers: Record<string, string>;
    rawTrailers: Array<string>;
    setTimeout: (msecs: number, callback?: () => void) => NodeHttp.IncomingMessage;
  };
  const normalizedHeaders = normalizeHeaders(innerHeader.headers);
  if (normalizedHeaders.host === undefined && typeof outerReq.headers.host === "string") {
    normalizedHeaders.host = outerReq.headers.host;
  }
  if (
    normalizedHeaders["x-forwarded-proto"] === undefined &&
    (typeof outerReq.headers["x-forwarded-proto"] === "string" ||
      relayRouteOf(outerReq.socket)?.mode === "e2ee-http")
  ) {
    normalizedHeaders["x-forwarded-proto"] =
      typeof outerReq.headers["x-forwarded-proto"] === "string"
        ? outerReq.headers["x-forwarded-proto"]
        : "https";
  }
  if (
    normalizedHeaders["x-forwarded-for"] === undefined &&
    typeof outerReq.headers["x-forwarded-for"] === "string"
  ) {
    normalizedHeaders["x-forwarded-for"] = outerReq.headers["x-forwarded-for"];
  }
  req.method = innerHeader.method.toUpperCase();
  req.url = innerHeader.path;
  req.headers = normalizedHeaders;
  req.rawHeaders = toRawHeaders(normalizedHeaders);
  req.httpVersion = "1.1";
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  req.socket = outerReq.socket;
  req.connection = outerReq.socket;
  req.complete = false;
  req.aborted = false;
  req.trailers = {};
  req.rawTrailers = [];
  req.setTimeout = (_msecs, _callback) => req;
  bodyStream.once("end", () => {
    req.complete = true;
  });
  syntheticRequestDeviceKeyIds.set(req, deviceKeyIdB64u);
  return { req, bodyStream };
};

const createEncryptedResponseProxy = (input: {
  readonly outerRes: NodeHttp.ServerResponse;
  readonly socket: NodeHttp.IncomingMessage["socket"];
  readonly responseKey: Uint8Array;
  readonly reqNonce: Uint8Array;
  readonly corsHeaders: Readonly<Record<string, string>>;
}): NodeHttp.ServerResponse => {
  const { outerRes, socket, responseKey, reqNonce, corsHeaders } = input;
  const emitter = new NodeEvents.EventEmitter();
  const headers = new Map<string, string | Array<string>>();

  let statusCode = 200;
  let statusMessage = "";
  let headersSent = false;
  let writableEnded = false;
  let destroyed = false;
  let backpressured = false;
  let pendingBytes = 0;
  let chunkIdx = 0;
  let outerStarted = false;
  let writeChain: Promise<void> = Promise.resolve();

  const cleanupOuterListeners = () => {
    outerRes.off("drain", onOuterDrain);
    outerRes.off("close", onOuterClose);
    outerRes.off("error", onOuterError);
  };

  const maybeEmitDrain = () => {
    if (
      backpressured &&
      !destroyed &&
      !writableEnded &&
      !outerRes.writableNeedDrain &&
      pendingBytes < RESPONSE_PROXY_HIGH_WATER_MARK
    ) {
      backpressured = false;
      emitter.emit("drain");
    }
  };

  const markDestroyed = (error?: Error) => {
    if (destroyed) return;
    destroyed = true;
    backpressured = false;
    cleanupOuterListeners();
    if (error && emitter.listenerCount("error") > 0) {
      emitter.emit("error", error);
    }
    emitter.emit("close");
  };

  const onOuterDrain = () => {
    maybeEmitDrain();
  };

  const onOuterClose = () => {
    if (!outerRes.writableFinished) {
      markDestroyed();
    } else {
      cleanupOuterListeners();
    }
  };

  const onOuterError = (error: Error) => {
    markDestroyed(error);
  };

  outerRes.on("drain", onOuterDrain);
  outerRes.once("close", onOuterClose);
  outerRes.once("error", onOuterError);

  const ensureOuterStarted = () => {
    if (outerStarted || destroyed || outerRes.destroyed || outerRes.writableEnded) return;
    outerStarted = true;
    outerRes.writeHead(200, {
      ...corsHeaders,
      "content-type": E2EE_HTTP_CONTENT_TYPE,
      "cache-control": "no-store",
    });
  };

  const waitForOuterDrain = (): Promise<void> => {
    if (destroyed || outerRes.destroyed || outerRes.writableEnded) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        outerRes.off("drain", done);
        outerRes.off("close", done);
        outerRes.off("error", done);
        resolve();
      };
      outerRes.once("drain", done);
      outerRes.once("close", done);
      outerRes.once("error", done);
    });
  };

  const writeEncryptedChunk = async (
    plaintext: Uint8Array,
    isHeader: boolean,
    isFinal: boolean,
  ): Promise<void> => {
    if (destroyed || outerRes.destroyed || outerRes.writableEnded) return;
    const idx = chunkIdx;
    chunkIdx += 1;
    const framed = await encodeHttpChunk({
      key: responseKey,
      reqNonce,
      direction: E2eeDirection.ServerToClient,
      chunkIdx: idx,
      isHeader,
      isFinal,
      plaintext,
    });
    if (destroyed || outerRes.destroyed || outerRes.writableEnded) return;
    ensureOuterStarted();
    if (!outerRes.write(framed)) {
      await waitForOuterDrain();
    }
  };

  const buildHeaderBytes = (): Uint8Array => {
    const serializedHeaders: Record<string, string | Array<string>> = {};
    for (const [k, v] of headers) {
      serializedHeaders[k] = v;
    }
    const payload: E2eeHttpResponseHeader = {
      status: statusCode,
      ...(statusMessage.length > 0 ? { statusText: statusMessage } : {}),
      headers: serializedHeaders,
    };
    return utf8ToBytes(JSON.stringify(payload));
  };

  const enqueueBodyBuffer = (data: Buffer): void => {
    if (data.byteLength === 0) return;
    pendingBytes += data.byteLength;
    writeChain = writeChain.then(async () => {
      try {
        if (destroyed || outerRes.destroyed || outerRes.writableEnded) return;
        if (!headersSent) {
          headersSent = true;
          await writeEncryptedChunk(buildHeaderBytes(), true, false);
        }
        let offset = 0;
        while (offset < data.byteLength) {
          if (destroyed || outerRes.destroyed || outerRes.writableEnded) return;
          const end = Math.min(data.byteLength, offset + E2EE_HTTP_MAX_CHUNK_PLAINTEXT_BYTES);
          const slice = data.subarray(offset, end);
          offset = end;
          await writeEncryptedChunk(slice, false, false);
        }
      } finally {
        pendingBytes = Math.max(0, pendingBytes - data.byteLength);
        maybeEmitDrain();
      }
    });
  };

  const proxy = Object.assign(emitter, {
    get statusCode() {
      return statusCode;
    },
    set statusCode(value: number) {
      statusCode = value;
    },
    get statusMessage() {
      return statusMessage;
    },
    set statusMessage(value: string) {
      statusMessage = value;
    },
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return writableEnded;
    },
    get writableFinished() {
      return outerRes.writableFinished;
    },
    get destroyed() {
      return destroyed;
    },
    get finished() {
      return writableEnded;
    },
    socket,
    connection: socket,
    setHeader(name: string, value: number | string | ReadonlyArray<string>) {
      const lower = name.toLowerCase();
      headers.set(lower, Array.isArray(value) ? value.map(String) : String(value));
      return proxy;
    },
    appendHeader(name: string, value: number | string | ReadonlyArray<string>) {
      const lower = name.toLowerCase();
      const incoming = Array.isArray(value) ? value.map(String) : [String(value)];
      const existing = headers.get(lower);
      if (existing === undefined) {
        headers.set(lower, incoming.length === 1 ? incoming[0]! : incoming);
      } else {
        const merged = Array.isArray(existing)
          ? [...existing, ...incoming]
          : [existing, ...incoming];
        headers.set(lower, merged);
      }
      return proxy;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    getHeaderNames() {
      return [...headers.keys()];
    },
    getHeaders() {
      const out: Record<string, string | Array<string>> = {};
      for (const [k, v] of headers) out[k] = v;
      return out;
    },
    hasHeader(name: string) {
      return headers.has(name.toLowerCase());
    },
    removeHeader(name: string) {
      headers.delete(name.toLowerCase());
    },
    writeHead(
      code: number,
      reasonOrHeaders?: string | NodeHttp.OutgoingHttpHeaders | NodeHttp.OutgoingHttpHeader[],
      maybeHeaders?: NodeHttp.OutgoingHttpHeaders | NodeHttp.OutgoingHttpHeader[],
    ) {
      statusCode = code;
      // Effect's NodeHttpServer calls writeHead(status, undefined, headers) when statusText is unset.
      const headerArg =
        typeof reasonOrHeaders === "string"
          ? ((statusMessage = reasonOrHeaders), maybeHeaders)
          : (reasonOrHeaders ?? maybeHeaders);
      if (Array.isArray(headerArg)) {
        const grouped = new Map<string, Array<string>>();
        for (let idx = 0; idx + 1 < headerArg.length; idx += 2) {
          const name = headerArg[idx];
          const value = headerArg[idx + 1];
          if (typeof name !== "string" || value === undefined) continue;
          const lower = name.toLowerCase();
          const list = grouped.get(lower) ?? [];
          if (Array.isArray(value)) {
            list.push(...value.map(String));
          } else {
            list.push(String(value));
          }
          grouped.set(lower, list);
        }
        for (const [k, list] of grouped) {
          headers.set(k, list.length === 1 ? list[0]! : list);
        }
      } else if (headerArg) {
        for (const [k, v] of Object.entries(headerArg)) {
          if (v !== undefined) proxy.setHeader(k, v);
        }
      }
      return proxy;
    },
    flushHeaders() {
      writeChain = writeChain.then(async () => {
        if (destroyed || outerRes.destroyed || outerRes.writableEnded) return;
        if (!headersSent) {
          headersSent = true;
          await writeEncryptedChunk(buildHeaderBytes(), true, false);
        }
      });
    },
    write(
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((error?: Error | null) => void),
      cb?: (error?: Error | null) => void,
    ) {
      const encoding = typeof encodingOrCb === "string" ? encodingOrCb : "utf8";
      const callback = typeof encodingOrCb === "function" ? encodingOrCb : cb;
      if (destroyed || writableEnded) {
        callback?.(new Error("Cannot write after E2EE response proxy closed."));
        return false;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, encoding) : Buffer.from(chunk);
      enqueueBodyBuffer(buf);
      if (callback) {
        void writeChain.then(
          () => callback(null),
          (error: Error) => callback(error),
        );
      }
      if (outerRes.writableNeedDrain || pendingBytes >= RESPONSE_PROXY_HIGH_WATER_MARK) {
        backpressured = true;
        return false;
      }
      return true;
    },
    end(
      chunkOrCb?: string | Uint8Array | (() => void),
      encodingOrCb?: BufferEncoding | (() => void),
      cb?: () => void,
    ) {
      if (writableEnded || destroyed) return proxy;
      writableEnded = true;
      if (typeof chunkOrCb === "string" || chunkOrCb instanceof Uint8Array) {
        const encoding = typeof encodingOrCb === "string" ? encodingOrCb : "utf8";
        const buf =
          typeof chunkOrCb === "string" ? Buffer.from(chunkOrCb, encoding) : Buffer.from(chunkOrCb);
        enqueueBodyBuffer(buf);
      }
      const callback =
        typeof chunkOrCb === "function"
          ? chunkOrCb
          : typeof encodingOrCb === "function"
            ? encodingOrCb
            : cb;
      writeChain = writeChain
        .then(async () => {
          if (destroyed || outerRes.destroyed || outerRes.writableEnded) return;
          if (!headersSent) {
            headersSent = true;
            await writeEncryptedChunk(buildHeaderBytes(), true, true);
          } else {
            await writeEncryptedChunk(new Uint8Array(0), false, true);
          }
          if (destroyed || outerRes.destroyed || outerRes.writableEnded) return;
          cleanupOuterListeners();
          outerRes.end();
          emitter.emit("finish");
          emitter.emit("close");
          callback?.();
        })
        .catch((error) => {
          markDestroyed(error as Error);
          if (!outerRes.writableEnded && !outerRes.destroyed) outerRes.destroy(error as Error);
        });
      return proxy;
    },
    cork() {},
    uncork() {},
    destroy(error?: Error) {
      markDestroyed(error);
      if (!outerRes.destroyed && !outerRes.writableEnded) {
        outerRes.destroy(error);
      }
      return proxy;
    },
  });

  return proxy as unknown as NodeHttp.ServerResponse;
};

const handleHandshake = async (
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  runtime: E2eeInterceptorRuntime,
  allowHandshake: (key: string) => boolean,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> => {
  const peerKey = relayRouteOf(req.socket)?.clientAddress ?? req.socket.remoteAddress ?? "unknown";
  if (!allowHandshake(peerKey)) {
    writeJson(
      res,
      429,
      { code: "rate_limited", message: "Too many E2EE handshake attempts." },
      corsHeaders,
    );
    return;
  }
  try {
    const raw = await readBodyLimited(req, HANDSHAKE_MAX_BODY_BYTES);
    const parsed = JSON.parse(raw.toString("utf8")) as Partial<E2eeHandshakeRequest>;
    if (
      typeof parsed.pairingToken !== "string" ||
      typeof parsed.clientEphemeralPub !== "string" ||
      typeof parsed.clientNonce !== "string" ||
      typeof parsed.clientProof !== "string"
    ) {
      writeJson(
        res,
        400,
        { code: "invalid_format", message: "Malformed E2EE handshake payload." },
        corsHeaders,
      );
      return;
    }
    const pairingSecret = await runtime.consumePairingSecret(parsed.pairingToken);
    if (pairingSecret === null) {
      writeJson(
        res,
        401,
        {
          code: "invalid_pairing_token",
          message: "Pairing token is unknown, expired, or already used.",
        },
        corsHeaders,
      );
      return;
    }
    const { response, derived } = respondServerHandshake({
      request: parsed as E2eeHandshakeRequest,
      pairingSecret,
      environmentId: runtime.environmentId,
    });
    await runtime.saveDeviceKey({
      deviceKeyId: derived.deviceKeyIdB64u,
      deviceKey: derived.deviceKey,
      suite: derived.suite,
    });
    writeJson(res, 200, response as unknown as Record<string, unknown>, corsHeaders);
  } catch (error) {
    if (error instanceof E2eeError) {
      const status = error.code === "auth_failed" ? 401 : 400;
      writeJson(res, status, { code: error.code, message: error.message }, corsHeaders);
      return;
    }
    writeJson(
      res,
      400,
      { code: "invalid_format", message: "Invalid E2EE handshake request." },
      corsHeaders,
    );
  }
};

const handleEncryptedHttpTunnel = async (
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  runtime: E2eeInterceptorRuntime,
  dispatchInner: (innerReq: NodeHttp.IncomingMessage, innerRes: NodeHttp.ServerResponse) => void,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> => {
  const headerValue = req.headers[E2EE_HTTP_HEADER];
  if (typeof headerValue !== "string") {
    writeJson(
      res,
      401,
      { code: "missing_e2ee_header", message: "Missing X-Snow-E2EE header." },
      corsHeaders,
    );
    return;
  }

  let parsedHeader;
  try {
    parsedHeader = parseE2eeHttpHeader(headerValue);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid X-Snow-E2EE header.";
    writeJson(res, 400, { code: "invalid_format", message }, corsHeaders);
    return;
  }

  const deviceKey = await runtime.getDeviceKey(parsedHeader.deviceKeyIdB64u);
  if (deviceKey === null) {
    writeJson(
      res,
      401,
      { code: "unknown_device", message: "Unknown E2EE device key." },
      corsHeaders,
    );
    return;
  }

  try {
    verifyE2eeHttpHeader({ parsed: parsedHeader, deviceKey });
    runtime.replayWindow.checkAndRecord(
      `http:${parsedHeader.deviceKeyIdB64u}:${parsedHeader.reqNonceB64u}`,
      parsedHeader.unixSec,
    );
  } catch (error) {
    if (error instanceof E2eeError) {
      writeJson(res, 401, { code: error.code, message: error.message }, corsHeaders);
      return;
    }
    writeJson(
      res,
      401,
      { code: "auth_failed", message: "E2EE header verification failed." },
      corsHeaders,
    );
    return;
  }

  const { requestKey, responseKey } = deriveHttpRequestKeys({
    deviceKey,
    deviceKeyId: parsedHeader.deviceKeyId,
    environmentId: runtime.environmentId,
    reqNonce: parsedHeader.reqNonce,
  });

  const decoder = new E2eeHttpChunkDecoder({
    key: requestKey,
    reqNonce: parsedHeader.reqNonce,
    direction: E2eeDirection.ClientToServer,
  });

  let synthetic:
    | { readonly req: NodeHttp.IncomingMessage; readonly bodyStream: NodeStream.PassThrough }
    | undefined;
  let innerRes: NodeHttp.ServerResponse | undefined;

  const abortInner = () => {
    if (synthetic && !synthetic.bodyStream.destroyed) {
      synthetic.req.aborted = true;
      synthetic.req.emit("aborted");
      synthetic.bodyStream.destroy();
    }
    if (innerRes && !innerRes.destroyed) {
      innerRes.destroy();
    }
  };

  const onOuterResClose = () => {
    if (!res.writableFinished) {
      abortInner();
    }
    req.off("close", onOuterReqClose);
  };

  const onOuterReqClose = () => {
    if (!req.complete && !res.writableFinished) {
      abortInner();
    }
  };

  res.once("close", onOuterResClose);
  req.once("close", onOuterReqClose);

  try {
    for await (const rawChunk of req) {
      if (res.destroyed) break;
      const piece =
        rawChunk instanceof Uint8Array ? rawChunk : Buffer.from(rawChunk as string, "utf8");
      const decodedChunks = await decoder.push(piece);
      for (const decoded of decodedChunks) {
        if (decoded.isHeader) {
          const innerHeader = parseHttpHeaderJson<E2eeHttpRequestHeader>(decoded.plaintext);
          synthetic = createSyntheticRequest(req, innerHeader, parsedHeader.deviceKeyIdB64u);
          innerRes = createEncryptedResponseProxy({
            outerRes: res,
            socket: req.socket,
            responseKey,
            reqNonce: parsedHeader.reqNonce,
            corsHeaders,
          });
          dispatchInner(synthetic.req, innerRes);
        } else if (synthetic !== undefined && decoded.plaintext.byteLength > 0) {
          if (synthetic.bodyStream.destroyed) break;
          if (!synthetic.bodyStream.write(decoded.plaintext)) {
            await new Promise<void>((resolve) => {
              const stream = synthetic!.bodyStream;
              if (stream.destroyed) {
                resolve();
                return;
              }
              const done = () => {
                stream.off("drain", done);
                stream.off("close", done);
                stream.off("error", done);
                resolve();
              };
              stream.once("drain", done);
              stream.once("close", done);
              stream.once("error", done);
            });
          }
        }
      }
    }
    if (res.destroyed) {
      abortInner();
      return;
    }
    decoder.finish();
    if (!synthetic) {
      writeJson(
        res,
        400,
        {
          code: "invalid_format",
          message: "Missing E2EE request header chunk.",
        },
        corsHeaders,
      );
      return;
    }
    synthetic.bodyStream.end();
  } catch (error) {
    if (synthetic && !synthetic.bodyStream.destroyed) {
      synthetic.bodyStream.destroy(error as Error);
    }
    if (!res.headersSent && !res.writableEnded) {
      if (error instanceof E2eeError) {
        const status = error.code === "auth_failed" || error.code === "replay" ? 401 : 400;
        writeJson(res, status, { code: error.code, message: error.message }, corsHeaders);
      } else {
        writeJson(
          res,
          400,
          { code: "invalid_format", message: "Failed to decrypt E2EE request." },
          corsHeaders,
        );
      }
    } else if (!res.writableEnded) {
      res.destroy(error as Error);
    }
  }
};

export function attachE2eeHttpInterceptor<T extends NodeHttp.Server>(
  server: T,
  bridge: E2eeHttpBridgeShape,
  options?: E2eeHttpInterceptorOptions,
): T {
  const allowHandshake = createRateLimiter();
  const originalEmit = server.emit.bind(server);

  const dispatchInner = (innerReq: NodeHttp.IncomingMessage, innerRes: NodeHttp.ServerResponse) => {
    originalEmit("request", innerReq, innerRes);
  };

  server.emit = ((event: string | symbol, ...args: Array<unknown>) => {
    if (event === "upgrade") {
      const req = args[0] as NodeHttp.IncomingMessage;
      const socket = args[1] as NodeStream.Duplex;
      if (req.url === E2EE_SOCKET_PATH) {
        const runtime = bridge.getRuntime();
        if (runtime === undefined) {
          socket.destroy();
          return true;
        }
        serveE2eeSocketGateway({
          req,
          socket,
          head: args[2] as Buffer,
          runtime,
          connect: (inner) => originalEmit("connection", inner),
        });
        return true;
      }
      const route = relayRouteOf(req.socket) ?? relayRouteOf(socket);
      if (route?.mode === "e2ee-http" && !isGatewayInnerSocket(req.socket)) {
        let allowed = false;
        try {
          const parsedUrl = new URL(req.url ?? "/", "http://localhost");
          allowed =
            req.url === E2EE_PREVIEW_PATH ||
            (parsedUrl.pathname === "/ws" &&
              parsedUrl.searchParams.get(E2EE_WS_QUERY_PARAM) === "1");
        } catch {
          allowed = false;
        }
        if (!allowed) {
          const body = JSON.stringify({
            code: "e2ee_required",
            message: "Application-layer E2EE is required over this relay route.",
          });
          if (!socket.destroyed && socket.writable) {
            socket.end(
              `HTTP/1.1 426 Upgrade Required\r\n` +
                `Content-Type: application/json; charset=utf-8\r\n` +
                `Content-Length: ${String(Buffer.byteLength(body, "utf8"))}\r\n` +
                `Cache-Control: no-store\r\n` +
                `Connection: close\r\n\r\n` +
                body,
            );
            // Node hands an upgraded socket over unread. Without this the client's close never
            // reaches `end`, so a relay stream that the relay already freed stays open here.
            socket.resume();
          } else if (!socket.destroyed) {
            socket.destroy();
          }
          return true;
        }
      }
      return Reflect.apply(originalEmit, server, [event, ...args]);
    }

    if (event !== "request") {
      return Reflect.apply(originalEmit, server, [event, ...args]);
    }
    const req = args[0] as NodeHttp.IncomingMessage;
    const res = args[1] as NodeHttp.ServerResponse;
    if (syntheticRequestDeviceKeyIds.has(req)) {
      return Reflect.apply(originalEmit, server, [event, ...args]);
    }

    const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";
    const method = (req.method ?? "GET").toUpperCase();

    // A browser asks before its GET of a plaintext path carries tracing headers, so the ask is
    // answered like the GET it covers; any other path stays closed.
    if (
      method === "OPTIONS" &&
      (pathname === E2EE_HANDSHAKE_PATH ||
        pathname === E2EE_HTTP_TUNNEL_PATH ||
        PLAINTEXT_RELAY_GET_WHITELIST.has(pathname))
    ) {
      writePreflight(req, res, options?.devAllowedOrigins);
      return true;
    }

    const corsHeaders = buildCorsHeaders(req, options?.devAllowedOrigins);

    if (method === "POST" && pathname === E2EE_HANDSHAKE_PATH) {
      const runtime = bridge.getRuntime();
      if (!runtime) {
        writeJson(
          res,
          503,
          { code: "e2ee_not_ready", message: "E2EE runtime is starting." },
          corsHeaders,
        );
        return true;
      }
      void handleHandshake(req, res, runtime, allowHandshake, corsHeaders);
      return true;
    }

    if (method === "POST" && pathname === E2EE_HTTP_TUNNEL_PATH) {
      const runtime = bridge.getRuntime();
      if (!runtime) {
        writeJson(
          res,
          503,
          { code: "e2ee_not_ready", message: "E2EE runtime is starting." },
          corsHeaders,
        );
        return true;
      }
      void handleEncryptedHttpTunnel(req, res, runtime, dispatchInner, corsHeaders);
      return true;
    }

    const route = relayRouteOf(req.socket);
    if (route?.mode === "e2ee-http") {
      const allowedPlaintext = method === "GET" && PLAINTEXT_RELAY_GET_WHITELIST.has(pathname);
      if (!allowedPlaintext) {
        writeJson(
          res,
          426,
          {
            code: "e2ee_required",
            message: "Application-layer E2EE is required over this relay route.",
          },
          corsHeaders,
        );
        return true;
      }
    }

    return Reflect.apply(originalEmit, server, [event, ...args]);
  }) as T["emit"];

  return server;
}
