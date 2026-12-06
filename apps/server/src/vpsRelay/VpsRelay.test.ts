// @effect-diagnostics nodeBuiltinImport:off - checks that the LAN listener's port really closes.
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, type AuthClientSession, type VpsRelayStatus } from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as WebhookDelivery from "../scheduledTasks/webhookDelivery.ts";
import * as ServerSettings from "../serverSettings.ts";
import { reconnectDelay } from "./relayLinkSupport.ts";
import * as VpsRelay from "./VpsRelay.ts";
import { advertisedHttpBaseUrl } from "./VpsRelay.ts";

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, privateNetworkOnly: true })),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vps-relay-test-" })));

const RELAY = {
  enabled: true,
  // Nothing listens here, so the relay keeps dialing while the LAN listener serves.
  endpoint: "https://127.0.0.1:9/",
  hostName: "mini.example.com",
  secret: "relay-test-secret",
};

type PinnedLanCall = Parameters<DirectEndpoints.DirectEndpoints["Service"]["setPinnedLan"]>[0];

const relayLayer = (input: {
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly policy?: Parameters<typeof ManagedPolicy.layerTest>[0];
  readonly pinnedLan?: Ref.Ref<ReadonlyArray<PinnedLanCall>>;
}) =>
  VpsRelay.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerConfig,
        ServerSettings.layerTest(input.settings),
        ManagedPolicy.layerTest(input.policy),
        FeatureFlags.layerTest(),
        Layer.succeed(
          WebhookDelivery.WebhookDelivery,
          WebhookDelivery.WebhookDelivery.of({
            deliver: () => Effect.succeed({ _tag: "not_found" as const }),
          }),
        ),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "test",
          legacyCookieName: undefined,
          listActive: () => Effect.succeed([]),
        }),
        Layer.succeed(VpsRelay.VpsRelayConnectionSink, { accept: () => {} }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          setPinnedLan: (pinned) =>
            input.pinnedLan === undefined
              ? Effect.void
              : Ref.update(input.pinnedLan, (calls) => [...calls, pinned]),
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );

const nextStatus = (predicate: (status: VpsRelayStatus | undefined) => boolean) =>
  Effect.flatMap(VpsRelay.VpsRelay, (relay) =>
    relay.statusChanges.pipe(Stream.filter(predicate), Stream.runHead, Effect.timeout("5 seconds")),
  ).pipe(Effect.map(Option.getOrUndefined));

it.live("runs the relay on a private-network-only server, as T3 Connect runs beside --lan", () =>
  Effect.gen(function* () {
    expect(yield* nextStatus((status) => status !== undefined)).toEqual({
      state: "failed",
      problem: "missing-secret",
    });
  }).pipe(Effect.provide(relayLayer({ settings: { vpsRelay: { ...RELAY, secret: "" } } }))),
);

it.live("a policy without remote clients keeps the relay and its LAN listener off", () =>
  Effect.gen(function* () {
    const pinnedLan = yield* Ref.make<ReadonlyArray<PinnedLanCall>>([]);
    yield* Effect.gen(function* () {
      expect(yield* nextStatus((status) => status !== undefined)).toEqual({
        state: "blocked",
        blockedBy: "managed-policy",
      });
    }).pipe(
      Effect.provide(
        relayLayer({
          settings: { vpsRelay: { ...RELAY, lanDirect: true } },
          policy: {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { clients: ["desktop", "local-browser"] },
          },
          pinnedLan,
        }),
      ),
    );
    expect(yield* Ref.get(pinnedLan)).toEqual([]);
  }),
);

it.live("opens no LAN port while LAN direct is off", () =>
  Effect.gen(function* () {
    const pinnedLan = yield* Ref.make<ReadonlyArray<PinnedLanCall>>([]);
    yield* Effect.gen(function* () {
      const status = yield* nextStatus((status) => status?.state === "connecting");
      expect(status !== undefined && "lan" in status).toBe(false);
    }).pipe(Effect.provide(relayLayer({ settings: { vpsRelay: RELAY }, pinnedLan })));
    expect(yield* Ref.get(pinnedLan)).toEqual([]);
  }),
);

it.live("reports the LAN listener while LAN direct is on, and closes it with the relay", () =>
  Effect.gen(function* () {
    const pinnedLan = yield* Ref.make<ReadonlyArray<PinnedLanCall>>([]);
    yield* Effect.gen(function* () {
      const status = yield* nextStatus((status) => status?.state === "connecting");
      const opened = (yield* Ref.get(pinnedLan))[0];
      expect(status?.state === "connecting" && status.lan).toEqual({
        state: "listening",
        port: opened?.port,
      });
      expect(opened?.hostKeyPin).toBe(
        status?.state === "connecting" ? status.endpoint.hostKeyPin : undefined,
      );
    }).pipe(
      Effect.provide(
        relayLayer({ settings: { vpsRelay: { ...RELAY, lanDirect: true } }, pinnedLan }),
      ),
    );
    const [opened, ...rest] = yield* Ref.get(pinnedLan);
    expect(rest).toEqual([undefined]);
    // The port is closed again, not only unadvertised.
    const refused = yield* Effect.callback<boolean>((resume) => {
      const socket = NodeNet.connect(opened?.port ?? 0, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resume(Effect.succeed(false));
      });
      socket.once("error", () => resume(Effect.succeed(true)));
    });
    expect(refused).toBe(true);
  }),
);

it("advertises the relay listener port on the host pairing URL", () => {
  const relay = {
    enabled: true,
    endpoint: "https://relay.example.com:28443/",
    hostName: "mini.example.com",
    secret: "relay-test-secret",
    lanDirect: false,
  };
  expect(advertisedHttpBaseUrl(relay)).toBe("https://mini.example.com:28443/");
  expect(advertisedHttpBaseUrl({ ...relay, endpoint: "https://relay.example.com/" })).toBe(
    "https://mini.example.com/",
  );
});

it("backs off consecutive relay disconnects and caps the wait", () => {
  expect(
    [1, 2, 3, 4, 5, 6, 12].map((attempt) => Duration.toMillis(reconnectDelay(attempt))),
  ).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
});

const activeSession = (sessionId: string): AuthClientSession => ({
  sessionId: AuthSessionId.make(sessionId),
  subject: "one-time-token",
  scopes: ["orchestration:read"],
  method: "dpop-access-token",
  client: { deviceType: "mobile" },
  issuedAt: DateTime.makeUnsafe("2026-12-05T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-01-04T00:00:00.000Z"),
  lastConnectedAt: null,
  connected: false,
  current: false,
});

it.live("turning the relay off revokes only the sessions paired through it", () =>
  Effect.gen(function* () {
    const revoked = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = VpsRelay.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerConfig,
          ServerSettings.layerTest({ vpsRelay: { enabled: false } }),
          ManagedPolicy.layerTest(),
          FeatureFlags.layerTest(),
          Layer.succeed(
            WebhookDelivery.WebhookDelivery,
            WebhookDelivery.WebhookDelivery.of({
              deliver: () => Effect.succeed({ _tag: "not_found" as const }),
            }),
          ),
          Layer.mock(SessionStore.SessionStore)({
            cookieName: "test",
            legacyCookieName: undefined,
            listActive: () =>
              Effect.succeed([activeSession("relay:phone"), activeSession("lan-laptop")]),
            revoke: (sessionId) =>
              Ref.update(revoked, (ids) => [...ids, sessionId]).pipe(Effect.as(true)),
          }),
          Layer.succeed(VpsRelay.VpsRelayConnectionSink, { accept: () => {} }),
          Layer.mock(DirectEndpoints.DirectEndpoints)({ setPinnedLan: () => Effect.void }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );
    yield* Effect.gen(function* () {
      const relay = yield* VpsRelay.VpsRelay;
      yield* relay.statusChanges.pipe(
        Stream.filter((status) => status === undefined),
        Stream.runHead,
        Effect.timeout("2 seconds"),
      );
      yield* Effect.yieldNow;
    }).pipe(Effect.provide(layer));
    expect(yield* Ref.get(revoked)).toEqual(["relay:phone"]);
  }),
);
