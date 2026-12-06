// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";

const servers = vi.hoisted((): Array<import("node:net").Server> => []);
// No interface here has a public address, so the listener's accepted sockets report one instead.
const spoof = vi.hoisted(() => ({ remoteAddress: undefined as string | undefined }));
vi.mock("node:net", async (importOriginal) => {
  const net = await importOriginal<typeof import("node:net")>();
  return {
    ...net,
    createServer: (onConnection: (socket: import("node:net").Socket) => void) => {
      const server = net.createServer((socket) => {
        if (spoof.remoteAddress !== undefined) {
          Object.defineProperty(socket, "remoteAddress", { value: spoof.remoteAddress });
        }
        onConnection(socket);
      });
      servers.push(server);
      return server;
    },
  };
});

import { admitPinnedLanClient, listenPinnedLan } from "./pinnedLan.ts";
import { issueSelfSignedCertificate } from "./selfSignedCertificate.ts";

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
});
const pin = hostKeyPinFromSpkiDer(
  new Uint8Array(publicKey.export({ type: "spki", format: "der" })),
);
const secureContext = NodeTls.createSecureContext({
  key: privateKey.export({ type: "pkcs8", format: "pem" }),
  cert: issueSelfSignedCertificate({
    privateKey,
    hostName: "mini.relay.example.com",
    notBefore: 1_767_225_600_000, // 2026-01-01
    notAfter: 2_082_758_400_000, // 2036-01-01
  }),
  minVersion: "TLSv1.3",
});

// A pinned client checks only the key; the certificate names the relay host, not the address.
const getPinned = (port: number) =>
  Effect.callback<{ readonly body: string; readonly presented: string }, Error>((resume) => {
    const request = NodeHttps.get(
      {
        host: "127.0.0.1",
        port,
        path: "/",
        rejectUnauthorized: false,
      },
      (response) => {
        const socket = response.socket as NodeTls.TLSSocket;
        const presented = hostKeyPinFromSpkiDer(
          new Uint8Array(
            socket.getPeerX509Certificate()!.publicKey.export({ type: "spki", format: "der" }),
          ),
        );
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () => resume(Effect.succeed({ body, presented })));
      },
    );
    request.on("error", (error) => resume(Effect.fail(error)));
  });

describe("listenPinnedLan", () => {
  it.live("serves the app's HTTP server over TLS with the relay's key", () =>
    Effect.gen(function* () {
      const server = NodeHttp.createServer((_request, response) => {
        response.end("same server");
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
      const listener = yield* listenPinnedLan({
        host: "127.0.0.1",
        preferredPort: 0,
        secureContext,
        onClient: (socket) => server.emit("connection", socket),
      });

      const answer = yield* getPinned(listener.port);

      expect(answer).toEqual({ body: "same server", presented: pin });
    }).pipe(Effect.scoped),
  );

  it.live("takes another port when the preferred one is held", () =>
    Effect.gen(function* () {
      const first = yield* listenPinnedLan({
        host: "127.0.0.1",
        preferredPort: 0,
        secureContext,
        onClient: (socket) => socket.destroy(),
      });
      const second = yield* listenPinnedLan({
        host: "127.0.0.1",
        preferredPort: first.port,
        secureContext,
        onClient: (socket) => socket.destroy(),
      });

      expect(second.port).not.toBe(first.port);
      expect(second.port).toBeGreaterThan(0);
    }).pipe(Effect.scoped),
  );

  it.live("takes a free port when the preferred one is out of range", () =>
    Effect.gen(function* () {
      // Node rejects port 65536 synchronously, before any "error" event.
      const listener = yield* listenPinnedLan({
        host: "127.0.0.1",
        preferredPort: 65_536,
        secureContext,
        onClient: (socket) => socket.destroy(),
      });

      expect(listener.port).toBeGreaterThan(0);
      expect(listener.port).toBeLessThan(65_536);
    }).pipe(Effect.scoped),
  );

  it.live("survives an accept error after it is listening", () =>
    Effect.gen(function* () {
      yield* listenPinnedLan({
        host: "127.0.0.1",
        preferredPort: 0,
        secureContext,
        onClient: (socket) => socket.destroy(),
      });

      expect(() => servers.at(-1)!.emit("error", new Error("EMFILE"))).not.toThrow();
    }).pipe(Effect.scoped),
  );

  it.live("closes a real connection from a public address before any TLS byte", () =>
    Effect.gen(function* () {
      const admitted: Array<NodeTls.TLSSocket> = [];
      const listener = yield* listenPinnedLan({
        host: "127.0.0.1",
        preferredPort: 0,
        secureContext,
        onClient: (socket) => admitted.push(socket),
      });
      spoof.remoteAddress = "203.0.113.7";
      yield* Effect.addFinalizer(() => Effect.sync(() => void (spoof.remoteAddress = undefined)));

      const received = yield* Effect.callback<Array<Buffer>, Error>((resume) => {
        const chunks: Array<Buffer> = [];
        const client = NodeNet.connect(listener.port, "127.0.0.1");
        client.on("connect", () => client.write("GET / HTTP/1.1\r\n\r\n"));
        client.on("data", (chunk) => chunks.push(chunk));
        client.on("error", () => resume(Effect.succeed(chunks)));
        client.on("close", () => resume(Effect.succeed(chunks)));
      });

      expect(received).toEqual([]);
      expect(admitted).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.each([
    ["no addresses", undefined, undefined, false],
    ["a public peer", "192.168.1.10", "203.0.113.7", false],
    ["a public local address", "198.51.100.4", "192.168.1.20", false],
    ["a LAN peer", "192.168.1.10", "192.168.1.20", true],
  ] as const)("admits %s only on the private network", (_name, local, remote, admit) => {
    const admitted: Array<NodeTls.TLSSocket> = [];
    const raw = new NodeNet.Socket();
    Object.defineProperties(raw, {
      localAddress: { value: local },
      remoteAddress: { value: remote },
    });
    admitPinnedLanClient(raw, { secureContext, onClient: (socket) => admitted.push(socket) });

    expect(raw.destroyed).toBe(!admit);
    expect(admitted).toHaveLength(admit ? 1 : 0);
    for (const socket of admitted) socket.destroy();
  });
});
