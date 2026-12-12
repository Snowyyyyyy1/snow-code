import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthTerminalOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  PreviewTunnelOpen,
  type ManagedPolicySummary,
  type ServerSettings,
} from "@t3tools/contracts";
import { randomBytes } from "@t3tools/shared/e2ee/crypto";
import { E2eeWsChannel, encodeWsInitFrame } from "@t3tools/shared/e2ee/frames";
import { deriveWsSessionKeys, previewDeviceKey } from "@t3tools/shared/e2ee/handshake";
import {
  bytesToUtf8,
  E2EE_PREVIEW_PATH,
  ReplayWindow,
  utf8ToBytes,
} from "@t3tools/shared/e2ee/protocol";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as E2eeKeyStore from "../e2ee/E2eeKeyStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";

const listen = (onConnection: (socket: NodeNet.Socket) => void) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ server: NodeNet.Server; sockets: Set<NodeNet.Socket> }>((resolve) => {
          const sockets = new Set<NodeNet.Socket>();
          const server = NodeNet.createServer((socket) => {
            sockets.add(socket);
            onConnection(socket);
          });
          server.listen(0, "127.0.0.1", () => resolve({ server, sockets }));
        }),
    ),
    ({ server, sockets }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
          }),
      ),
  ).pipe(Effect.map(({ server }) => ({ port: (server.address() as NodeNet.AddressInfo).port })));

/** Settings the route reads; `set` publishes a change as the real service does. */
const makeSettings = Effect.fn(function* (
  enablePreviewTunnel = true,
  managedPolicy?: ManagedPolicySummary,
  /** Applied right after the first read, as a change landing while a tunnel dials. */
  afterFirstRead?: Partial<ServerSettings>,
) {
  const current = yield* Ref.make<ServerSettings>({
    ...DEFAULT_SERVER_SETTINGS,
    enablePreviewTunnel,
  });
  const changes = yield* PubSub.unbounded<ServerSettings>();
  const set = (patch: Partial<ServerSettings>) =>
    Ref.updateAndGet(current, (settings) => ({ ...settings, ...patch })).pipe(
      Effect.flatMap((settings) => PubSub.publish(changes, settings)),
    );
  let pendingChange = afterFirstRead;
  return {
    set,
    layer: Layer.mock(ServerSettingsService, {
      managedPolicy,
      getSettings: Ref.get(current).pipe(
        Effect.tap(() => {
          const change = pendingChange;
          pendingChange = undefined;
          return change ? set(change) : Effect.void;
        }),
      ),
      streamChanges: Stream.fromPubSub(changes),
      subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    }),
  };
});

const environmentId = EnvironmentId.make("preview-host");
const deviceKey = randomBytes(32);

/** Serves the tunnel route; `wsTicket=reader` authenticates without terminal:operate. */
const serveTunnel = (
  sessionInvalidated: Effect.Effect<void> = Effect.never,
  settings?: Layer.Layer<ServerSettingsService>,
) =>
  Effect.gen(function* () {
    const settingsLayer = settings ?? (yield* makeSettings()).layer;
    const services = yield* Layer.build(
      HttpRouter.serve(PreviewTunnel.routeLayer, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
        Layer.provide(
          Layer.mock(E2eeKeyStore.E2eeKeyStore, {
            getDeviceKeyRecord: () => Effect.succeedSome({ deviceKey, sessionId: "tunnel-test" }),
            replayWindow: new ReplayWindow(),
            registerActiveSocket: () => () => {},
          }),
        ),
        Layer.provide(PreviewTunnel.layer.pipe(Layer.provide(settingsLayer))),
        Layer.provide(
          Layer.mock(SessionStore.SessionStore, {
            cookieName: "t3_session",
            legacyCookieName: undefined,
            awaitInvalidation: () => sessionInvalidated,
          }),
        ),
        Layer.provide(
          Layer.mock(EnvironmentAuth.EnvironmentAuth, {
            authenticateWebSocketUpgrade: (request) =>
              Effect.succeed({
                sessionId: AuthSessionId.make(
                  request.url.includes("wsTicket=other") ? "other" : "tunnel-test",
                ),
                subject: "tunnel-test",
                method: "bearer-access-token",
                scopes: request.url.includes("wsTicket=reader")
                  ? [AuthOrchestrationReadScope]
                  : [AuthOrchestrationReadScope, AuthTerminalOperateScope],
              }),
          }),
        ),
      ),
    );
    const origin = new URL(
      HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
    );
    return { origin: `ws://${origin.host}`, port: Number(origin.port) };
  });

const openTunnel = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocket(url)),
    (socket) => Effect.sync(() => socket.terminate()),
  );

/** How the route turned down a tunnel: its status, and whether it marked the port as the reason. */
const refusal = (client: NodeWS.WebSocket) =>
  Effect.promise(
    () =>
      new Promise<{ status: number | undefined; portRefused: boolean }>((resolve, reject) => {
        client.on("unexpected-response", (_request, response) =>
          resolve({
            status: response.statusCode,
            portRefused:
              response.headers[PreviewTunnel.PREVIEW_TUNNEL_PORT_REFUSED_HEADER] !== undefined,
          }),
        );
        client.on("open", () => reject(new Error("tunnel opened")));
        client.on("error", reject);
      }),
  );

it.effect("pipes bytes both ways between the WebSocket and the loopback port", () =>
  Effect.gen(function* () {
    const upstreamReceived: number[] = [];
    const upstream = yield* listen((socket) => {
      socket.write(Uint8Array.of(0x10, 0x11));
      socket.on("data", (chunk) => {
        upstreamReceived.push(...chunk);
        socket.write(Buffer.concat([Uint8Array.of(0xee), chunk]));
      });
    });
    const tunnel = yield* serveTunnel();
    const client = yield* openTunnel(`${tunnel.origin}/api/preview/tunnel?port=${upstream.port}`);
    const clientReceived: number[] = [];
    const done = Promise.withResolvers<void>();
    client.on("error", done.reject);
    client.on("message", (data: Buffer) => {
      clientReceived.push(...data);
      if (clientReceived.length === 2) client.send(Uint8Array.of(0x01, 0x02, 0x03));
      if (clientReceived.length === 6) done.resolve();
    });
    yield* Effect.promise(() => done.promise);
    expect(upstreamReceived).toEqual([0x01, 0x02, 0x03]);
    expect(clientReceived).toEqual([0x10, 0x11, 0xee, 0x01, 0x02, 0x03]);
  }),
);

it.effect.each([
  { case: "the server's own port", target: "self", ticket: "operator", portRefused: true },
  {
    case: "a session without terminal:operate",
    target: "listed",
    ticket: "reader",
    portRefused: false,
  },
] as const)("refuses $case with 403 before dialling", ({ target, ticket, portRefused }) =>
  Effect.gen(function* () {
    let dialled = 0;
    const countDial = (socket: NodeNet.Socket) => {
      dialled++;
      socket.destroy();
    };
    const listed = yield* listen(countDial);
    const tunnel = yield* serveTunnel();
    const port = { listed: listed.port, self: tunnel.port }[target];
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${port}&wsTicket=${ticket}`,
    );
    const response = yield* refusal(client);
    expect(response).toEqual({ status: 403, portRefused });
    expect(dialled).toBe(0);
  }),
);

it.effect("closes an open tunnel when its session is revoked", () =>
  Effect.gen(function* () {
    const upstreamClosed = Promise.withResolvers<void>();
    const upstream = yield* listen((socket) => socket.on("close", () => upstreamClosed.resolve()));
    const revoked = yield* Deferred.make<void>();
    const tunnel = yield* serveTunnel(Deferred.await(revoked));
    const client = yield* openTunnel(`${tunnel.origin}/api/preview/tunnel?port=${upstream.port}`);
    yield* Effect.promise(() => new Promise((resolve) => client.once("open", resolve)));
    const clientClosed = new Promise((resolve) => client.once("close", resolve));
    yield* Deferred.succeed(revoked, undefined);
    yield* Effect.promise(() => Promise.all([clientClosed, upstreamClosed.promise]));
  }),
);

it.effect.each([
  { case: "the setting", enabled: false, policy: undefined },
  {
    case: "a policy, whatever the setting",
    enabled: true,
    policy: {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { previewTunnel: false },
    } satisfies ManagedPolicySummary,
  },
])("refuses every tunnel with 403 when $case turns it off", ({ enabled, policy }) =>
  Effect.gen(function* () {
    let dialled = 0;
    const listed = yield* listen((socket) => {
      dialled++;
      socket.destroy();
    });
    const settings = yield* makeSettings(enabled, policy);
    const tunnel = yield* serveTunnel(Effect.never, settings.layer);
    const client = yield* openTunnel(`${tunnel.origin}/api/preview/tunnel?port=${listed.port}`);
    const status = yield* Effect.promise(
      () =>
        new Promise<{ status: number | undefined; disabled: boolean }>((resolve, reject) => {
          client.on("unexpected-response", (_request, response) =>
            resolve({
              status: response.statusCode,
              disabled:
                response.headers[PreviewTunnel.PREVIEW_TUNNEL_DISABLED_HEADER] !== undefined,
            }),
          );
          client.on("open", () => reject(new Error("tunnel opened")));
          client.on("error", reject);
        }),
    );
    expect(status).toEqual({ status: 403, disabled: true });
    expect(dialled).toBe(0);
  }),
);

it.effect("closes an open tunnel when the setting turns it off", () =>
  Effect.gen(function* () {
    const upstreamClosed = Promise.withResolvers<void>();
    const upstream = yield* listen((socket) => socket.on("close", () => upstreamClosed.resolve()));
    const settings = yield* makeSettings();
    const tunnel = yield* serveTunnel(Effect.never, settings.layer);
    const client = yield* openTunnel(`${tunnel.origin}/api/preview/tunnel?port=${upstream.port}`);
    yield* Effect.promise(() => new Promise((resolve) => client.once("open", resolve)));
    const clientClosed = new Promise((resolve) => client.once("close", resolve));
    yield* settings.set({ enablePreviewTunnel: false });
    yield* Effect.promise(() => Promise.all([clientClosed, upstreamClosed.promise]));
  }),
);

const encodeOpen = Schema.encodeEffect(PreviewTunnelOpen);

const openEncrypted = Effect.fnUntraced(function* (origin: string, port: number, ticket: string) {
  const keys = {
    deviceKey: previewDeviceKey(deviceKey),
    deviceKeyId: randomBytes(16),
    environmentId,
    connNonce: randomBytes(16),
  };
  const channel = new E2eeWsChannel({ role: "client", ...deriveWsSessionKeys(keys) });
  const ws = yield* openTunnel(origin + E2EE_PREVIEW_PATH);
  const socket = yield* Socket.fromWebSocket(Effect.succeed(ws));
  const pull = yield* Socket.readerBytes(socket);
  const writer = yield* socket.writer;
  const send = (bytes: Uint8Array) =>
    Effect.promise(() => channel.seal(bytes)).pipe(Effect.flatMap(writer.write));
  yield* writer.write(encodeWsInitFrame(keys));
  yield* send(utf8ToBytes(yield* encodeOpen({ port, ticket })));
  const receive = Effect.flatMap(pull, (frames) =>
    Effect.forEach(frames, (frame) =>
      Effect.promise(async () => (await channel.open(frame)).plaintext),
    ),
  );
  return { receive, send };
});

it.live(
  "authenticates a preview before dialling and preserves binary traffic until revocation",
  () =>
    Effect.gen(function* () {
      const closed = Promise.withResolvers<void>();
      const upstream = yield* listen((socket) => {
        socket.on("data", (data) => socket.write(data));
        socket.on("close", () => closed.resolve());
      });
      const revoked = yield* Deferred.make<void>();
      const tunnel = yield* serveTunnel(Deferred.await(revoked));
      const client = yield* openEncrypted(tunnel.origin, upstream.port, "operator");
      expect(bytesToUtf8((yield* client.receive)[0])).toBe("connected");
      const bytes = Uint8Array.of(0, 255, 128, 1);
      yield* client.send(bytes);
      expect((yield* client.receive)[0]).toEqual(bytes);
      yield* Deferred.succeed(revoked, undefined);
      yield* Effect.promise(() => closed.promise);
      expect(yield* Effect.isFailure(client.receive)).toBe(true);
    }),
);

it.live("only reports a port refusal after validating the media scope and bound session", () =>
  Effect.gen(function* () {
    let dialled = 0;
    const listed = yield* listen((socket) => {
      dialled++;
      socket.destroy();
    });
    const tunnel = yield* serveTunnel();
    for (const ticket of ["reader", "other"]) {
      const client = yield* openEncrypted(tunnel.origin, listed.port, ticket);
      expect(yield* Effect.isFailure(client.receive)).toBe(true);
    }
    const raw = yield* openTunnel(tunnel.origin + E2EE_PREVIEW_PATH);
    const socket = yield* Socket.fromWebSocket(Effect.succeed(raw));
    const pull = yield* Socket.readerBytes(socket);
    const writer = yield* socket.writer;
    yield* writer.write(yield* encodeOpen({ port: listed.port, ticket: "operator" }));
    expect(yield* Effect.isFailure(pull)).toBe(true);
    expect(dialled).toBe(0);
    const probe = yield* openEncrypted(tunnel.origin, tunnel.port, "operator");
    expect(bytesToUtf8((yield* probe.receive)[0])).toBe("refused");
  }),
);
