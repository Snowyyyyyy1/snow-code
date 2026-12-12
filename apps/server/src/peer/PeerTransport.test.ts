// oxlint-disable effecttsgo/node-builtin-import -- Local TLS servers count decrypted request bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";

import { generatePairingSecret } from "@t3tools/shared/e2ee/handshake";
import { ReplayWindow, toBase64Url } from "@t3tools/shared/e2ee/protocol";
import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Stream from "effect/Stream";

import { attachE2eeHttpInterceptor } from "../e2ee/e2eeHttpInterceptor.ts";
import { tagRelayRoute } from "../vpsRelay/relayRoute.ts";
import {
  httpClientFor,
  isPinMismatch,
  performPeerE2eeHandshake,
  PinnedHttpsAgent,
} from "./PeerTransport.ts";

const fixture = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const identity = (name: string) => ({
  key: fixture(`${name}-key.pem`),
  cert: fixture(`${name}-cert.pem`),
});
const host = identity("pinned-host");
const pin = hostKeyPinFromSpkiDer(
  new NodeCrypto.X509Certificate(host.cert).publicKey.export({ type: "spki", format: "der" }),
);
const webSocketKey = Buffer.alloc(16).toString("base64");
const accept = NodeCrypto.createHash("sha1")
  .update(webSocketKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
  .digest("base64");

const serve = async (credentials: ReturnType<typeof identity>) => {
  let bytes = 0;
  let connections = 0;
  const server = NodeHttps.createServer(credentials, (_request, response) => response.end("ok"));
  server.on("secureConnection", (socket) => {
    connections += 1;
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
    });
  });
  server.on("upgrade", (_request, socket) => {
    socket.end(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP listener");
  return {
    origin: `https://127.0.0.1:${address.port}`,
    bytes: () => bytes,
    connections: () => connections,
    [Symbol.asyncDispose]: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const get = (origin: string) =>
  Effect.gen(function* () {
    const legacy = yield* HttpClient.HttpClient;
    const client = yield* httpClientFor(legacy, origin, pin);
    const response = yield* client.get(origin, { headers: { authorization: "Bearer test" } });
    return yield* response.text;
  }).pipe(Effect.provide(FetchHttpClient.layer));

const upgrade = (origin: string, agent: NodeHttps.Agent) =>
  new Promise<number>((resolve, reject) => {
    NodeHttps.get(origin, {
      agent,
      headers: {
        authorization: "Bearer test",
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": webSocketKey,
        "sec-websocket-version": "13",
      },
    })
      .on("upgrade", (response, socket) => {
        socket.destroy();
        resolve(response.statusCode ?? 0);
      })
      .on("response", (response) => {
        response.resume();
        reject(new Error(`Expected upgrade, received ${response.statusCode}`));
      })
      .on("error", reject);
  });

const listen = (credentials: ReturnType<typeof identity>) =>
  Effect.acquireDisposable(Effect.promise(() => serve(credentials)));

it.effect("connects over HTTP and upgrades to WebSocket with the pinned key", () =>
  Effect.gen(function* () {
    const peer = yield* listen(host);
    expect(yield* get(peer.origin)).toBe("ok");
    expect(yield* Effect.promise(() => upgrade(peer.origin, new PinnedHttpsAgent(pin)))).toBe(101);
    expect(peer.bytes()).toBeGreaterThan(0);
  }),
);

it.effect("reuses one pinned TLS connection for sequential requests", () =>
  Effect.gen(function* () {
    const peer = yield* listen(host);
    expect(yield* get(peer.origin)).toBe("ok");
    expect(yield* get(peer.origin)).toBe("ok");
    expect(peer.connections()).toBe(1);
  }),
);

it.effect.each([
  ["other-host", undefined],
  ["test-ca-issued", fixture("test-ca-cert.pem")],
] as const)("refuses %s before any decrypted HTTP or WebSocket request bytes", ([name, ca]) =>
  Effect.gen(function* () {
    const peer = yield* listen(identity(name));
    if (ca !== undefined) {
      const agent = new NodeHttps.Agent({ ca, keepAlive: false });
      yield* Effect.addFinalizer(() => Effect.sync(() => agent.destroy()));
      expect(yield* Effect.promise(() => upgrade(peer.origin, agent))).toBe(101);
    }
    const before = peer.bytes();
    expect(isPinMismatch(yield* get(peer.origin).pipe(Effect.flip))).toBe(true);
    yield* Effect.promise(() =>
      expect(upgrade(peer.origin, new PinnedHttpsAgent(pin))).rejects.toSatisfy(isPinMismatch),
    );
    expect(peer.bytes()).toBe(before);
  }),
);

it.effect("handshakes, tunnels JSON RPC, and streams decrypted chunks in real time over E2EE", () =>
  Effect.gen(function* () {
    const environmentId = "env-peer-e2ee-test";
    const pairingToken = "peer-pairing-token-123";
    const pairingSecret = generatePairingSecret();
    const deviceKeys = new Map<string, Uint8Array>();
    let secretConsumed = false;
    let releaseSecondChunk: (() => void) | undefined;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    const server = NodeHttp.createServer((req, res) => {
      if (req.url === "/mcp" && req.method === "POST") {
        const chunks: Array<Buffer> = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              auth: req.headers.authorization,
              host: req.headers.host,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            }),
          );
        });
        return;
      }
      if (req.url === "/api/links/thread/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: first\n\n");
        void secondChunkGate.then(() => {
          res.write("data: second\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("connection", (socket) => {
      tagRelayRoute(socket, {
        kind: "relay",
        mode: "e2ee-http",
        clientAddress: undefined,
        keyExchange: undefined,
      });
    });
    attachE2eeHttpInterceptor(server, {
      setRuntime: () => {},
      getRuntime: () => ({
        environmentId,
        replayWindow: new ReplayWindow(),
        consumePairingSecret: async (token) => {
          if (secretConsumed || token !== pairingToken) return null;
          secretConsumed = true;
          return pairingSecret;
        },
        saveDeviceKey: async ({ deviceKeyId, deviceKey }) => {
          deviceKeys.set(deviceKeyId, deviceKey);
        },
        getDeviceKey: async (deviceKeyId) => deviceKeys.get(deviceKeyId) ?? null,
        registerActiveSocket: () => () => {},
      }),
    });

    const origin = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (address === null || typeof address === "string") {
          throw new Error("Expected a TCP listener");
        }
        return `http://127.0.0.1:${address.port}`;
      }),
      () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
    );

    const baseClient = yield* HttpClient.HttpClient;
    // Plaintext non-bypass request over e2ee-http route is rejected with 426.
    const plaintextRes = yield* baseClient.execute(
      HttpClientRequest.post(`${origin}/mcp`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ ping: true }),
      ),
    );
    expect(plaintextRes.status).toBe(426);

    // Handshake + encrypted client
    const e2ee = yield* performPeerE2eeHandshake(baseClient, origin, {
      pairingToken,
      pairingSecret: toBase64Url(pairingSecret),
      environmentId,
    });
    const client = yield* httpClientFor(baseClient, origin, undefined, e2ee);

    // 1. Encrypted JSON RPC
    const mcpRes = yield* client.execute(
      HttpClientRequest.post(`${origin}/mcp`).pipe(
        HttpClientRequest.setHeaders({ authorization: "Bearer peer-tok" }),
        HttpClientRequest.bodyJsonUnsafe({ method: "tools/list" }),
      ),
    );
    expect(mcpRes.status).toBe(200);
    expect(yield* mcpRes.json).toEqual({
      auth: "Bearer peer-tok",
      host: new URL(origin).host,
      body: { method: "tools/list" },
    });

    // 2. Real-time streaming decryption (chunk 1 arrives before server releases chunk 2)
    const streamRes = yield* HttpClient.withScope(client).execute(
      HttpClientRequest.get(`${origin}/api/links/thread/stream`),
    );
    expect(streamRes.status).toBe(200);
    const readable = yield* Stream.toReadableStreamEffect(streamRes.stream);
    const reader = readable.getReader();
    const decoder = new TextDecoder();
    const first = yield* Effect.promise(() => reader.read());
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toBe("data: first\n\n");
    releaseSecondChunk?.();
    const restParts: Array<string> = [];
    while (true) {
      const next = yield* Effect.promise(() => reader.read());
      if (next.done) break;
      restParts.push(decoder.decode(next.value));
    }
    expect(restParts.join("")).toBe("data: second\n\n");
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);
