import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, type AuthClientSession } from "@t3tools/contracts";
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
import { reconnectDelay } from "./relayLink.ts";
import * as VpsRelay from "./VpsRelay.ts";
import { advertisedHttpBaseUrl } from "./VpsRelay.ts";

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, privateNetworkOnly: true })),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vps-relay-test-" })));

it.live("runs the relay on a private-network-only server, as T3 Connect runs beside --lan", () =>
  Effect.gen(function* () {
    const relay = yield* VpsRelay.VpsRelay;
    const status = yield* relay.statusChanges.pipe(
      Stream.filter((status) => status !== undefined),
      Stream.runHead,
      Effect.timeout("2 seconds"),
    );
    expect(Option.getOrUndefined(status)).toEqual({ state: "failed", problem: "missing-secret" });
  }).pipe(
    Effect.provide(
      VpsRelay.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerConfig,
            ServerSettings.layerTest({
              vpsRelay: {
                enabled: true,
                endpoint: "https://relay.example.com/",
                hostName: "mini.example.com",
              },
            }),
            ManagedPolicy.layerTest(),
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
            Layer.mock(DirectEndpoints.DirectEndpoints)({ setPinnedLan: () => Effect.void }),
            Layer.mock(DirectEndpoints.DirectEndpoints)({ setPinnedLan: () => Effect.void }),
          ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    ),
  ),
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
