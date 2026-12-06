// @effect-diagnostics nodeBuiltinImport:off - a fake relay and its clients on real loopback sockets.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  VPS_RELAY_AGENT_HOOKS_PATH,
  VPS_RELAY_AUTH_SCHEME,
  VPS_RELAY_CONTROL_PATH,
  VPS_RELAY_STREAM_PATH,
  VPS_RELAY_STREAM_PROTOCOL,
  type VpsRelayHeldHook,
  type VpsRelaySettings,
  type VpsRelayStatus,
} from "@t3tools/contracts";
import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as WebhookDelivery from "../scheduledTasks/webhookDelivery.ts";
import * as ServerSettings from "../serverSettings.ts";
import { connectRelayLink } from "./relayLink.ts";
import { relayRouteOf } from "./relayRoute.ts";
import { issueSelfSignedCertificate } from "./selfSignedCertificate.ts";
import * as VpsRelay from "./VpsRelay.ts";

const SECRET = "relay-link-test-secret";
const HOST_NAME = "mini.localhost";
const CERTIFICATE_DATES = { notBefore: 1_767_225_600_000, notAfter: 2_082_758_400_000 };

const identity = (hostName: string) => {
  const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: issueSelfSignedCertificate({ privateKey, hostName, ...CERTIFICATE_DATES }),
    pin: hostKeyPinFromSpkiDer(
      NodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" }),
    ),
  };
};

// The host verifies the relay's certificate as any https client does, so the test trusts it.
const relayIdentity = identity("localhost");
NodeTls.setDefaultCACertificates([...NodeTls.getCACertificates("default"), relayIdentity.cert]);

/** Speaks the relay side of the contract: control socket, pooled streams, one client listener. */
class FakeRelay {
  readonly events = new NodeEvents.EventEmitter();
  readonly idle: Array<NodeStream.Duplex> = [];
  readonly authorizations: Array<string | undefined> = [];
  readonly sockets = new Set<NodeNet.Socket>();
  readonly heldHooks: Array<VpsRelayHeldHook> = [];
  readonly acks: Array<string> = [];
  pulls = 0;
  control: NodeWS.WebSocket | undefined;
  streamsOpened = 0;

  readonly server: NodeHttps.Server;
  readonly clients: NodeNet.Server;

  constructor(server: NodeHttps.Server, clients: NodeNet.Server) {
    this.server = server;
    this.clients = clients;
  }

  static start = () =>
    Effect.acquireRelease(
      Effect.promise(async () => {
        // The request listener reads the relay through this cell: the server exists before
        // the object that owns it, and no request can arrive before listening starts.
        let self: FakeRelay | undefined;
        const server = NodeHttps.createServer(
          {
            key: relayIdentity.key,
            cert: relayIdentity.cert,
            minVersion: "TLSv1.3",
          },
          (request, response) => {
            const relay = self;
            if (relay === undefined) {
              response.writeHead(503).end();
              return;
            }
            if (request.headers.authorization !== `${VPS_RELAY_AUTH_SCHEME} ${SECRET}`) {
              response.writeHead(401).end();
              return;
            }
            const url = new URL(request.url ?? "/", "https://localhost");
            if (request.method === "GET" && url.pathname === VPS_RELAY_AGENT_HOOKS_PATH) {
              relay.pulls += 1;
              const limit = Number(url.searchParams.get("limit") ?? "20");
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify({ hooks: relay.heldHooks.slice(0, limit) }));
              relay.events.emit("change");
              return;
            }
            const ack = url.pathname.match(/^\/v1\/agent\/hooks\/([^/]+)\/ack$/);
            if (request.method === "POST" && ack) {
              const deliveryId = decodeURIComponent(ack[1]!);
              relay.acks.push(deliveryId);
              const index = relay.heldHooks.findIndex((hook) => hook.deliveryId === deliveryId);
              if (index >= 0) relay.heldHooks.splice(index, 1);
              response.writeHead(204).end();
              relay.events.emit("change");
              return;
            }
            response.writeHead(404).end();
          },
        );
        const clients = NodeNet.createServer();
        const relay = new FakeRelay(server, clients);
        self = relay;
        // Upgraded and spliced sockets leave the servers' own bookkeeping, so close tracks them.
        const track = (socket: NodeNet.Socket) => {
          relay.sockets.add(socket);
          socket.once("close", () => relay.sockets.delete(socket));
        };
        server.on("connection", track);
        clients.on("connection", track);
        const controls = new NodeWS.WebSocketServer({ noServer: true });
        server.on("upgrade", (request, socket, head) => {
          relay.authorizations.push(request.headers.authorization);
          if (request.headers.authorization !== `${VPS_RELAY_AUTH_SCHEME} ${SECRET}`) {
            socket.end("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n");
            return;
          }
          if (request.url === VPS_RELAY_CONTROL_PATH) {
            controls.handleUpgrade(request, socket, head, (control) => {
              relay.control = control;
              relay.events.emit("change");
            });
            return;
          }
          if (request.url !== VPS_RELAY_STREAM_PATH) return socket.destroy();
          if (request.headers.upgrade !== VPS_RELAY_STREAM_PROTOCOL) {
            socket.end(
              "HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n",
            );
            return;
          }
          socket.write(
            `HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: ${VPS_RELAY_STREAM_PROTOCOL}\r\n\r\n`,
          );
          relay.streamsOpened += 1;
          relay.idle.push(socket);
          socket.once("close", () => {
            const index = relay.idle.indexOf(socket);
            if (index >= 0) relay.idle.splice(index, 1);
          });
          relay.events.emit("change");
        });
        // Splices each client onto an idle stream after the assignment line, as R1 does.
        clients.on("connection", (client) => {
          const stream = relay.idle.shift();
          if (stream === undefined) return client.destroy();
          const assignment = { streamId: "s1", serverName: HOST_NAME, clientAddress: "8.8.8.8" };
          stream.write(`${JSON.stringify(assignment)}\n`);
          client.pipe(stream);
          stream.pipe(client);
          client.on("error", () => stream.destroy());
          stream.on("error", () => client.destroy());
        });
        await Promise.all([
          new Promise<void>((resolve) => server.listen(0, "localhost", resolve)),
          new Promise<void>((resolve) => clients.listen(0, "localhost", resolve)),
        ]);
        return relay;
      }),
      (relay) =>
        Effect.promise(async () => {
          for (const socket of relay.sockets) socket.destroy();
          await Promise.all([
            new Promise((resolve) => relay.server.close(resolve)),
            new Promise((resolve) => relay.clients.close(resolve)),
          ]);
        }),
    );

  get endpoint() {
    return `https://localhost:${(this.server.address() as NodeNet.AddressInfo).port}`;
  }

  get clientPort() {
    return (this.clients.address() as NodeNet.AddressInfo).port;
  }

  /** Resolves on the first relay change, or now, that makes `ready` true. */
  until(ready: () => boolean) {
    return Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          const check = () => {
            if (!ready()) return;
            this.events.off("change", check);
            resolve();
          };
          this.events.on("change", check);
          check();
        }),
    );
  }
}

const settingsFor = (relay: FakeRelay, secret = SECRET): VpsRelaySettings => ({
  enabled: true,
  endpoint: relay.endpoint,
  hostName: HOST_NAME,
  secret,
  lanDirect: false,
});

/** A client that reaches the host by SNI through the relay and reads the host's key pin. */
const connectClient = (relay: FakeRelay) =>
  Effect.promise(
    () =>
      new Promise<{ socket: NodeTls.TLSSocket; pin: string }>((resolve, reject) => {
        const socket = NodeTls.connect({
          host: "localhost",
          port: relay.clientPort,
          servername: HOST_NAME,
          ALPNProtocols: ["http/1.1"],
          // The pin, not a CA, authenticates the host.
          rejectUnauthorized: false,
        });
        socket.once("secureConnect", () => {
          const spki = socket
            .getPeerX509Certificate()!
            .publicKey.export({ type: "spki", format: "der" });
          resolve({ socket, pin: hostKeyPinFromSpkiDer(spki) });
        });
        socket.once("error", reject);
      }),
  );

const get = (socket: NodeTls.TLSSocket) =>
  Effect.promise(
    () =>
      new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        const request = NodeHttp.request({
          createConnection: () => socket,
          path: "/whoami",
          headers: { host: HOST_NAME, "x-forwarded-for": "127.0.0.1" },
        });
        request.once("response", (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => (body += chunk));
          response.once("end", () => resolve({ status: response.statusCode, body }));
        });
        request.once("error", reject);
        request.end();
      }),
  );

const echoOverWebSocket = (socket: NodeTls.TLSSocket, text: string) =>
  Effect.promise(
    () =>
      new Promise<string>((resolve, reject) => {
        const client = new NodeWS.WebSocket(`wss://${HOST_NAME}/echo`, {
          createConnection: () => socket,
        });
        client.once("open", () => client.send(text));
        client.once("message", (data) => {
          resolve(data.toString());
          client.close();
        });
        client.once("error", reject);
      }),
  );

/** The app server stand-in: answers with the route its socket carries and echoes WebSockets. */
const makeHostServer = Effect.acquireRelease(
  Effect.sync(() => {
    const server = NodeHttp.createServer((request, response) => {
      const route = relayRouteOf(request.socket);
      response.end(JSON.stringify({ ...route, forwarded: request.headers["x-forwarded-for"] }));
    });
    const echo = new NodeWS.WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket, head) =>
      echo.handleUpgrade(request, socket, head, (client) =>
        client.on("message", (data) => client.send(data.toString())),
      ),
    );
    return server;
  }),
  (server) => Effect.sync(() => server.closeAllConnections()),
);

describe("connectRelayLink", () => {
  it.live("carries a pinned client session through the relay to the host's HTTP server", () =>
    Effect.gen(function* () {
      const relay = yield* FakeRelay.start();
      const host = identity(HOST_NAME);
      const server = yield* makeHostServer;
      const pools: Array<number> = [];
      yield* connectRelayLink({
        relay: settingsFor(relay),
        secureContext: NodeTls.createSecureContext({
          key: host.key,
          cert: host.cert,
          minVersion: "TLSv1.3",
        }),
        onPoolChange: (idle) => pools.push(idle),
        onClient: (socket) => server.emit("connection", socket),
        onHooksPending: () => {},
      }).pipe(Effect.forkScoped);
      yield* relay.until(() => relay.idle.length === 6);

      const { socket, pin } = yield* connectClient(relay);
      expect(pin).toBe(host.pin);
      expect(socket.getProtocol()).toBe("TLSv1.3");
      const response = yield* get(socket);
      expect(response.status).toBe(200);
      // The relay's claim is display only, and the client's forwarded header changes nothing.
      expect(JSON.parse(response.body)).toMatchObject({
        kind: "relay",
        clientAddress: "8.8.8.8",
        keyExchange: expect.stringMatching(/^(post-quantum|classical)$/),
        forwarded: "127.0.0.1",
      });
      // The host refills the pool after each assignment; the relay only asks for missing ones.
      yield* relay.until(() => relay.idle.length === 6 && relay.streamsOpened === 7);

      const second = yield* connectClient(relay);
      expect(yield* echoOverWebSocket(second.socket, "ping")).toBe("ping");
      expect(pools.at(-1)).toBe(6);
    }),
  );

  it.live("opens the streams the relay asks for", () =>
    Effect.gen(function* () {
      const relay = yield* FakeRelay.start();
      const host = identity(HOST_NAME);
      yield* connectRelayLink({
        relay: settingsFor(relay),
        secureContext: NodeTls.createSecureContext({ key: host.key, cert: host.cert }),
        onPoolChange: () => {},
        onClient: (socket) => socket.destroy(),
        onHooksPending: () => {},
      }).pipe(Effect.forkScoped);
      yield* relay.until(() => relay.idle.length === 6);
      relay.control!.send(JSON.stringify({ type: "demand", count: 3 }));
      yield* relay.until(() => relay.idle.length === 9);
    }),
  );

  it.live("caps open streams when the relay keeps demanding more", () =>
    Effect.gen(function* () {
      const relay = yield* FakeRelay.start();
      const host = identity(HOST_NAME);
      const demandRead = yield* Deferred.make<void>();
      let dialed = 0;
      yield* connectRelayLink({
        relay: settingsFor(relay),
        secureContext: NodeTls.createSecureContext({ key: host.key, cert: host.cert }),
        onPoolChange: () => {},
        onStreamOpen: () => {
          dialed += 1;
        },
        onClient: (socket) => socket.destroy(),
        onHooksPending: () => Deferred.doneUnsafe(demandRead, Effect.void),
      }).pipe(Effect.forkScoped);
      yield* relay.until(() => relay.idle.length === 6);
      relay.control!.send(JSON.stringify({ type: "demand", count: 30 }));
      relay.control!.send(JSON.stringify({ type: "demand", count: 30 }));
      relay.control!.send(JSON.stringify({ type: "hooks-pending", count: 1 }));
      yield* Deferred.await(demandRead);

      expect(dialed).toBeLessThanOrEqual(32);
      yield* relay.until(() => relay.streamsOpened === dialed);
      expect(relay.idle.length).toBeLessThanOrEqual(32);
    }),
  );

  it.live("invokes the hooks callback instead of opening streams for hooks-pending", () =>
    Effect.gen(function* () {
      const relay = yield* FakeRelay.start();
      const host = identity(HOST_NAME);
      const pending: Array<number> = [];
      yield* connectRelayLink({
        relay: settingsFor(relay),
        secureContext: NodeTls.createSecureContext({ key: host.key, cert: host.cert }),
        onPoolChange: () => {},
        onClient: (socket) => socket.destroy(),
        onHooksPending: (count) => pending.push(count),
      }).pipe(Effect.forkScoped);
      yield* relay.until(() => relay.idle.length === 6);
      // Control frames arrive in order, so once the demand streams exist the hooks-pending
      // frame was already read; it must have opened none of the streams itself.
      relay.control!.send(JSON.stringify({ type: "hooks-pending", count: 2 }));
      relay.control!.send(JSON.stringify({ type: "demand", count: 1 }));
      yield* relay.until(() => relay.idle.length === 7);
      expect(pending).toEqual([2]);
      expect(relay.streamsOpened).toBe(7);
    }),
  );

  it.live("fails as unauthorized when the relay rejects the secret", () =>
    Effect.gen(function* () {
      const relay = yield* FakeRelay.start();
      const host = identity(HOST_NAME);
      const error = yield* connectRelayLink({
        relay: settingsFor(relay, "a-wrong-secret"),
        secureContext: NodeTls.createSecureContext({ key: host.key, cert: host.cert }),
        onPoolChange: () => {},
        onClient: (socket) => socket.destroy(),
        onHooksPending: () => {},
      }).pipe(Effect.flip);
      expect(relay.authorizations).toEqual([`${VPS_RELAY_AUTH_SCHEME} a-wrong-secret`]);
      expect({ problem: error.problem, connected: error.connected }).toEqual({
        problem: "unauthorized",
        connected: false,
      });
    }),
  );
});

describe("VpsRelay", () => {
  const layerWebhookDelivery = (
    deliver: WebhookDelivery.WebhookDelivery["Service"]["deliver"] = () =>
      Effect.succeed({ _tag: "not_found" as const }),
  ) =>
    Layer.succeed(WebhookDelivery.WebhookDelivery, WebhookDelivery.WebhookDelivery.of({ deliver }));

  const statusLayer = (
    settings: VpsRelaySettings,
    deliver?: WebhookDelivery.WebhookDelivery["Service"]["deliver"],
  ) =>
    VpsRelay.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-vps-relay-link-test-" }),
          ServerSettings.layerTest({ vpsRelay: settings }),
          ManagedPolicy.layerTest(),
          FeatureFlags.layerTest(),
          layerWebhookDelivery(deliver),
          Layer.mock(SessionStore.SessionStore)({
            cookieName: "test",
            legacyCookieName: undefined,
            listActive: () => Effect.succeed([]),
          }),
          Layer.succeed(VpsRelay.VpsRelayConnectionSink, { accept: (socket) => socket.destroy() }),
          Layer.mock(DirectEndpoints.DirectEndpoints)({ setPinnedLan: () => Effect.void }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );

  const heldHook = (deliveryId: string, token: string): VpsRelayHeldHook => ({
    deliveryId,
    receivedAt: "2026-01-01T00:00:00.000Z",
    method: "POST",
    hookId: "hook-one",
    rawHookId: "hook-one",
    rawToken: encodeURIComponent(token),
    query: "a=1",
    headers: { "x-github-event": "push", "content-type": "application/json" },
    bodyBase64: Buffer.from(JSON.stringify({ ref: "main" })).toString("base64"),
  });

  it.live("dials again after the relay drops its control connection", () =>
    Effect.gen(function* () {
      const relay = yield* FakeRelay.start();
      const seen = yield* Effect.gen(function* () {
        const service = yield* VpsRelay.VpsRelay;
        const seen: Array<VpsRelayStatus | undefined> = [];
        const connected = yield* Deferred.make<void>();
        const watcher = yield* service.statusChanges.pipe(
          Stream.tap((status) => Effect.sync(() => seen.push(status))),
          Stream.filter((status) => status?.state === "connected"),
          Stream.tap(() => Deferred.succeed(connected, undefined)),
          Stream.take(2),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Deferred.await(connected);
        const first = relay.control!;
        first.terminate();
        yield* relay.until(() => relay.control !== first && relay.idle.length === 6);
        yield* Fiber.join(watcher);
        return seen;
      }).pipe(Effect.provide(statusLayer(settingsFor(relay))));
      const states = seen.map((status) =>
        status?.state === "connecting" ? `connecting:${status.problem ?? ""}` : status?.state,
      );
      // Without the QUIC sidecar the pooled TCP streams are the transport.
      for (const status of seen) {
        if (status?.state === "connected") {
          expect(status.transport).toBe("pool");
          expect(status.quic).toBeUndefined();
        }
      }
      expect(states.at(-1)).toBe("connected");
      expect(states).toContain("connecting:unreachable");
    }),
  );

  it.live("drains held webhooks in order, acking each before the next delivery", () =>
    Effect.gen(function* () {
      const relay = yield* FakeRelay.start();
      relay.heldHooks.push(heldHook("d1", "tok/en"), heldHook("d2", "tok2"));
      const delivered: Array<{ token: string; acksAtDelivery: Array<string> }> = [];
      const deliver: WebhookDelivery.WebhookDelivery["Service"]["deliver"] = (request) =>
        Effect.sync(() => {
          delivered.push({ token: request.token, acksAtDelivery: [...relay.acks] });
          return { _tag: "workflow_accepted" as const, runId: "run-1" };
        });
      yield* Effect.gen(function* () {
        yield* VpsRelay.VpsRelay;
        yield* relay.until(() => relay.acks.length === 2);
      }).pipe(Effect.provide(statusLayer(settingsFor(relay), deliver)));

      // In pull order, each acked before the next delivery; the token came from the raw segment.
      expect(delivered.map((entry) => entry.token)).toEqual(["tok/en", "tok2"]);
      expect(delivered[0]!.acksAtDelivery).toEqual([]);
      expect(delivered[1]!.acksAtDelivery).toEqual(["d1"]);
      expect(relay.acks).toEqual(["d1", "d2"]);
      expect(relay.heldHooks).toEqual([]);
    }),
  );

  it.live("wakes the drain when the control socket announces held webhooks", () =>
    Effect.gen(function* () {
      const relay = yield* FakeRelay.start();
      const delivered = yield* Deferred.make<string>();
      const deliver: WebhookDelivery.WebhookDelivery["Service"]["deliver"] = (request) =>
        Deferred.succeed(delivered, request.relayDeliveryId ?? "").pipe(
          Effect.as({ _tag: "workflow_accepted" as const, runId: "run-1" }),
        );
      yield* Effect.gen(function* () {
        yield* VpsRelay.VpsRelay;
        // The first drain pulls an empty inbox, then waits as long as 30 seconds; only the
        // control message can deliver the hook within this test.
        yield* relay.until(() => relay.pulls >= 1 && relay.control !== undefined);
        relay.heldHooks.push(heldHook("d3", "tok3"));
        relay.control!.send(JSON.stringify({ type: "hooks-pending", count: 1 }));
        expect(yield* Deferred.await(delivered)).toBe("d3");
        yield* relay.until(() => relay.acks.includes("d3"));
      }).pipe(Effect.provide(statusLayer(settingsFor(relay), deliver)));
    }),
  );
});
