// oxlint-disable effecttsgo/node-builtin-import -- drives a raw NodeHttp server through the gateway as a relay stream would.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { randomBytes } from "@t3tools/shared/e2ee/crypto";
import { toBase64Url } from "@t3tools/shared/e2ee/protocol";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect } from "vite-plus/test";

import { E2eeWebSocket } from "../../../../packages/client-runtime/src/e2ee/e2eeWebSocket.ts";
import { tagRelayRoute } from "../vpsRelay/relayRoute.ts";
import * as E2eeKeyStore from "./E2eeKeyStore.ts";
import { attachE2eeHttpInterceptor } from "./e2eeHttpInterceptor.ts";

const ENVIRONMENT_ID = "env-socket-gateway-test";
const ECHO = "/api/device-hub/echo";

interface Outcome {
  readonly opened: boolean;
  readonly messages: ReadonlyArray<string | ReadonlyArray<number>>;
  readonly close: { readonly code: number; readonly reason: string };
  readonly errored: boolean;
}

/** Runs `onOpen` once open and collects what happens until the socket closes. */
const exchange = (socket: WebSocket, onOpen: (socket: WebSocket) => void = () => {}) =>
  new Promise<Outcome>((resolve) => {
    socket.binaryType = "arraybuffer";
    let opened = false;
    let errored = false;
    const messages: Array<string | ReadonlyArray<number>> = [];
    socket.addEventListener("open", () => {
      opened = true;
      onOpen(socket);
    });
    socket.addEventListener("message", (event) =>
      messages.push(
        typeof event.data === "string"
          ? event.data
          : [...new Uint8Array(event.data as ArrayBuffer)],
      ),
    );
    socket.addEventListener("error", () => {
      errored = true;
    });
    socket.addEventListener("close", (event) =>
      resolve({ opened, messages, close: { code: event.code, reason: event.reason }, errored }),
    );
  });

describe("E2EE socket gateway", () => {
  it.layer(
    E2eeKeyStore.layer.pipe(Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  )((it) => {
    it.effect("carries a plaintext route's WebSocket over an encrypted relay route", () =>
      Effect.gen(function* () {
        const keyStore = yield* E2eeKeyStore.E2eeKeyStore;
        const bridge = E2eeKeyStore.createE2eeHttpBridge();
        yield* E2eeKeyStore.bindHttpBridge(bridge, ENVIRONMENT_ID);
        const deviceKeyId = randomBytes(16);
        const deviceKey = randomBytes(32);
        yield* keyStore.saveDeviceKey({ deviceKeyId: toBase64Url(deviceKeyId), deviceKey });

        const upgrades: Array<string> = [];
        const server = attachE2eeHttpInterceptor(NodeHttp.createServer(), bridge);
        // Every connection arrives as a relay stream does, so plaintext upgrades are refused.
        server.on("connection", (socket) =>
          tagRelayRoute(socket, {
            kind: "relay",
            mode: "e2ee-http",
            clientAddress: undefined,
            keyExchange: undefined,
          }),
        );
        const routes = new NodeWS.WebSocketServer({ noServer: true });
        server.on("upgrade", (req, socket, head) => {
          upgrades.push(req.url ?? "");
          if (!req.url?.startsWith(`${ECHO}?wsTicket=good`)) {
            socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
            return;
          }
          routes.handleUpgrade(req, socket, head, (ws) =>
            ws.on("message", (data, isBinary) => {
              if (!isBinary && data.toString() === "bye") return ws.close(4321, "tab closed");
              ws.send(data, { binary: isBinary });
            }),
          );
        });
        yield* Effect.acquireRelease(
          Effect.promise(
            () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
          ),
          () => Effect.sync(() => server.close()),
        );
        const origin = `ws://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
        const key = { environmentId: ENVIRONMENT_ID, deviceKeyId, deviceKey };

        const plain = yield* Effect.promise(() =>
          exchange(new WebSocket(`${origin}${ECHO}?wsTicket=good`)),
        );
        expect(plain.opened).toBe(false);

        const encrypted = yield* Effect.promise(() =>
          exchange(new E2eeWebSocket(`${origin}${ECHO}?wsTicket=good`, key), (socket) => {
            socket.send("hello");
            socket.send(Uint8Array.of(0, 255, 7));
            socket.send("bye");
          }),
        );
        expect(encrypted).toEqual({
          opened: true,
          messages: ["hello", [0, 255, 7]],
          close: { code: 4321, reason: "tab closed" },
          errored: false,
        });

        // A refused route never opens, as a refused plain upgrade does not.
        const refused = yield* Effect.promise(() =>
          exchange(new E2eeWebSocket(`${origin}${ECHO}?wsTicket=bad`, key)),
        );
        expect(refused).toMatchObject({ opened: false, errored: true, close: { code: 1006 } });

        // RPC and the preview tunnel have their own encrypted endpoints; the gateway opens neither.
        for (const path of ["/ws?wsTicket=good", "/api/preview/tunnel?port=1&wsTicket=good"]) {
          const outside = yield* Effect.promise(() =>
            exchange(new E2eeWebSocket(`${origin}${path}`, key)),
          );
          expect(outside.opened).toBe(false);
        }

        const stranger = yield* Effect.promise(() =>
          exchange(
            new E2eeWebSocket(`${origin}${ECHO}?wsTicket=good`, {
              ...key,
              deviceKey: randomBytes(32),
            }),
          ),
        );
        expect(stranger.opened).toBe(false);

        // Only the gateway's inner hops reach the route: the relay-facing plaintext upgrade was
        // refused, and neither an outside path nor a stranger's key got further.
        expect(upgrades).toEqual([`${ECHO}?wsTicket=good`, `${ECHO}?wsTicket=bad`]);

        // Revoking the device key ends a socket it opened, as it ends RPC sockets.
        const revokedSocket = new E2eeWebSocket(`${origin}${ECHO}?wsTicket=good`, key);
        const revokedOpen = new Promise((resolve) =>
          revokedSocket.addEventListener("open", resolve, { once: true }),
        );
        const revoked = exchange(revokedSocket);
        yield* Effect.promise(() => revokedOpen);
        yield* keyStore.revokeDeviceKey(toBase64Url(deviceKeyId));
        expect(yield* Effect.promise(() => revoked)).toMatchObject({
          opened: true,
          close: { code: 1006 },
        });
      }).pipe(Effect.scoped),
    );
  });
});
