// @effect-diagnostics nodeBuiltinImport:off -- Local TLS servers count decrypted request bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";

import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { httpClientFor, isPinMismatch, PinnedHttpsAgent } from "./PeerTransport.ts";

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
