// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- terminates raw NodeHttp upgrades before Effect router dispatch.
/**
 * [INPUT]: depends on the E2EE frame codec and socket key from @t3tools/shared/e2ee, the stream route paths from @t3tools/contracts, the interceptor runtime from ./E2eeKeyStore.ts, and relay route tags from ../vpsRelay/relayRoute.ts.
 * [OUTPUT]: provides serveE2eeSocketGateway and isGatewayInnerSocket.
 * [POS]: the encrypted front door for the stream routes (device hub, server browser stream, voice), which were built for plaintext. ./e2eeHttpInterceptor.ts hands it `E2EE_SOCKET_PATH` upgrades; it opens the named route through the same HTTP server, on a socket that carries the outer connection's addresses and relay tag, so routing, tickets and scopes stay those of a direct connection. RPC and the preview tunnel have their own encrypted endpoints and are not reachable through it.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import type * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  DEVICE_HUB_ROUTE_PREFIX,
  PREVIEW_STREAM_ROUTE_PREFIX,
  SPEECH_STREAM_PATH,
} from "@t3tools/contracts";
import {
  E2eeWsChannel,
  GatewayMessage,
  decodeGatewayMessage,
  encodeGatewayMessage,
  parseWsInitFrame,
  verifyWsInitFrame,
} from "@t3tools/shared/e2ee/frames";
import { deriveWsSessionKeys, socketDeviceKey } from "@t3tools/shared/e2ee/handshake";
import { bytesToUtf8, toBase64Url } from "@t3tools/shared/e2ee/protocol";

import { relayRouteOf, tagRelayRoute } from "../vpsRelay/relayRoute.ts";
import type { E2eeInterceptorRuntime } from "./E2eeKeyStore.ts";

// Past this many bytes waiting on either side, the other side stops being read, so a slow link
// backs up into the sender as it would without the gateway.
const HIGH_WATER_BYTES = 4 * 1024 * 1024;
const OPEN_TIMEOUT_MS = 10_000;

const innerSockets = new WeakSet<object>();

/** Whether this socket is the gateway's own connection into the HTTP server. */
export const isGatewayInnerSocket = (socket: object): boolean => innerSockets.has(socket);

const FORWARDED_HEADERS = ["host", "origin", "user-agent", "x-forwarded-for", "x-forwarded-proto"];
// The request line comes from this base, never from the outer Host header, which the relay sets.
const INNER_ORIGIN = "ws://gateway.invalid";
// What a direct connection's socket says about its peer, so address-based checks see the same.
const MIRRORED_SOCKET_FIELDS = [
  "localAddress",
  "localPort",
  "remoteAddress",
  "remotePort",
  "remoteFamily",
  "encrypted",
] as const;

const isGatewayRoute = (pathname: string) =>
  pathname.startsWith(`${DEVICE_HUB_ROUTE_PREFIX}/`) ||
  pathname.startsWith(`${PREVIEW_STREAM_ROUTE_PREFIX}/`) ||
  pathname === SPEECH_STREAM_PATH;

const toBytes = (data: NodeWS.RawData): Uint8Array =>
  Array.isArray(data)
    ? new Uint8Array(Buffer.concat(data))
    : data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

/** The route URL an Open message names, or null when it is not a gateway route on this server. */
const parseOpen = (payload: Uint8Array): URL | null => {
  try {
    const { path } = JSON.parse(bytesToUtf8(payload)) as { readonly path?: unknown };
    if (typeof path !== "string" || !path.startsWith("/")) return null;
    const url = new URL(path, INNER_ORIGIN);
    url.hash = "";
    return url.origin === INNER_ORIGIN && isGatewayRoute(url.pathname) ? url : null;
  } catch {
    return null;
  }
};

// Codes a close frame may carry; anything else (1006 for a dropped link, say) closes as 1000.
const sendableCloseCode = (code: number) =>
  (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
  (code >= 3000 && code <= 4999)
    ? code
    : 1000;

export const serveE2eeSocketGateway = (input: {
  readonly req: NodeHttp.IncomingMessage;
  readonly socket: NodeStream.Duplex;
  readonly head: Buffer;
  readonly runtime: E2eeInterceptorRuntime;
  readonly connect: (socket: NodeStream.Duplex) => void;
}): void => {
  const { req, runtime } = input;
  const server = new NodeWS.WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.handleUpgrade(req, input.socket, input.head, (outer) => {
    server.close();
    let channel: E2eeWsChannel | undefined;
    let inner: NodeWS.WebSocket | undefined;
    let ready = false;
    let ended = false;
    let pendingBytes = 0;
    let unregister = () => {};
    let incoming: Promise<void> = Promise.resolve();
    const openTimer = setTimeout(() => outer.terminate(), OPEN_TIMEOUT_MS);

    const end = () => {
      ended = true;
      clearTimeout(openTimer);
      unregister();
      inner?.terminate();
    };
    const fail = () => {
      end();
      outer.terminate();
    };

    // Resolves once the sealed frame is queued on the outer socket, in call order.
    const send = (kind: GatewayMessage, payload: Uint8Array | string): Promise<void> => {
      if (channel === undefined || outer.readyState !== NodeWS.WebSocket.OPEN) {
        return Promise.resolve();
      }
      const plaintext = encodeGatewayMessage(kind, payload);
      pendingBytes += plaintext.byteLength;
      if (pendingBytes > HIGH_WATER_BYTES) inner?.pause();
      return channel.seal(plaintext).then((sealed) => {
        outer.send(sealed, () => {
          pendingBytes -= plaintext.byteLength;
          if (pendingBytes <= HIGH_WATER_BYTES / 2 && inner?.isPaused) inner.resume();
        });
      }, fail);
    };

    let closing = false;
    const closeOuter = (code: number, reason: string) => {
      if (closing) return;
      closing = true;
      clearTimeout(openTimer);
      void send(GatewayMessage.Close, JSON.stringify({ code, reason })).then(() =>
        outer.close(1000),
      );
    };

    const sendInner = (data: Uint8Array | string) => {
      const route = inner;
      if (route === undefined) return;
      route.send(data, () => {
        if (route.bufferedAmount <= HIGH_WATER_BYTES / 2 && outer.isPaused) outer.resume();
      });
      if (route.bufferedAmount > HIGH_WATER_BYTES) outer.pause();
    };

    const openRoute = (url: URL) => {
      const [client, host] = NodeStream.duplexPair();
      innerSockets.add(host);
      const outerSocket = req.socket as Partial<NodeNet.Socket> & { readonly encrypted?: boolean };
      for (const field of MIRRORED_SOCKET_FIELDS) {
        Object.defineProperty(host, field, { value: outerSocket[field], enumerable: true });
      }
      const route = relayRouteOf(req.socket) ?? relayRouteOf(input.socket);
      if (route !== undefined) tagRelayRoute(host, route);
      const headers: Record<string, string> = {};
      for (const name of FORWARDED_HEADERS) {
        const value = req.headers[name];
        if (typeof value === "string") headers[name] = value;
      }
      const socket = new NodeWS.WebSocket(url, {
        createConnection: () => client,
        perMessageDeflate: false,
        headers,
      });
      inner = socket;
      socket.on("open", () => {
        clearTimeout(openTimer);
        ready = true;
        send(GatewayMessage.Ready, new Uint8Array(0));
      });
      socket.on("message", (data, isBinary) =>
        send(isBinary ? GatewayMessage.Binary : GatewayMessage.Text, toBytes(data)),
      );
      // A refused upgrade (no ticket, missing scope, unknown route) ends the route before it
      // opened, and the client reports it as a failed connection, as a direct refusal would be.
      socket.on("unexpected-response", (_request, response) => {
        response.resume();
        closeOuter(1006, String(response.statusCode ?? ""));
      });
      socket.on("error", () => closeOuter(1006, ""));
      socket.on("close", (code, reason) =>
        closeOuter(ready ? code : 1006, ready ? reason.toString("utf8") : ""),
      );
      input.connect(host);
    };

    const receive = async (data: NodeWS.RawData, isBinary: boolean) => {
      if (ended) return;
      if (!isBinary) return fail();
      const bytes = toBytes(data);
      if (channel === undefined) {
        const parsed = parseWsInitFrame(bytes);
        const deviceKeyIdB64u = toBase64Url(parsed.deviceKeyId);
        const deviceKey = await runtime.getDeviceKey(deviceKeyIdB64u);
        if (ended) return;
        if (deviceKey === null) return fail();
        const key = socketDeviceKey(deviceKey);
        verifyWsInitFrame({ parsed, deviceKey: key });
        runtime.replayWindow.checkAndRecord(
          `socket:${deviceKeyIdB64u}:${toBase64Url(parsed.connNonce)}`,
          parsed.unixSec,
        );
        channel = new E2eeWsChannel({
          role: "server",
          ...deriveWsSessionKeys({
            deviceKey: key,
            deviceKeyId: parsed.deviceKeyId,
            environmentId: runtime.environmentId,
            connNonce: parsed.connNonce,
          }),
        });
        // Revoking the device key ends its open gateway sockets, as it ends its RPC sockets.
        unregister = runtime.registerActiveSocket(deviceKeyIdB64u, fail);
        return;
      }
      const message = decodeGatewayMessage((await channel.open(bytes)).plaintext);
      if (ended) return;
      if (inner === undefined) {
        const url = message.kind === GatewayMessage.Open ? parseOpen(message.payload) : null;
        return url === null ? fail() : openRoute(url);
      }
      if (!ready) return fail();
      switch (message.kind) {
        case GatewayMessage.Text:
          return sendInner(bytesToUtf8(message.payload));
        case GatewayMessage.Binary:
          return sendInner(message.payload);
        case GatewayMessage.Close: {
          const { code, reason } = JSON.parse(bytesToUtf8(message.payload)) as {
            readonly code: number;
            readonly reason: string;
          };
          return inner.close(sendableCloseCode(code), reason);
        }
        default:
          return fail();
      }
    };

    // Frames wait here while earlier ones decrypt; past the high-water mark the outer socket stops
    // being read, so a fast sender cannot queue without bound.
    let queuedBytes = 0;
    outer.on("message", (data, isBinary) => {
      const size = Array.isArray(data)
        ? data.reduce((total, chunk) => total + chunk.byteLength, 0)
        : data.byteLength;
      queuedBytes += size;
      if (queuedBytes > HIGH_WATER_BYTES) outer.pause();
      incoming = incoming
        .then(() => receive(data, isBinary))
        .catch(fail)
        .finally(() => {
          queuedBytes -= size;
          const route = inner;
          const routeDrained = route === undefined || route.bufferedAmount <= HIGH_WATER_BYTES / 2;
          if (queuedBytes <= HIGH_WATER_BYTES / 2 && routeDrained && outer.isPaused) {
            outer.resume();
          }
        });
    });
    outer.on("close", end);
    outer.on("error", fail);
  });
};
