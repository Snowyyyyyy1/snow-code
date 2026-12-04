import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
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

it.live("reports why a private-network-only server cannot run the relay", () =>
  Effect.gen(function* () {
    const relay = yield* VpsRelay.VpsRelay;
    const status = yield* relay.statusChanges.pipe(
      Stream.filter((status) => status !== undefined),
      Stream.runHead,
      Effect.timeout("2 seconds"),
    );
    expect(Option.getOrUndefined(status)).toEqual({
      state: "blocked",
      blockedBy: "private-network-only",
    });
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
                secret: "relay-test-secret",
              },
            }),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              WebhookDelivery.WebhookDelivery,
              WebhookDelivery.WebhookDelivery.of({
                deliver: () => Effect.succeed({ _tag: "not_found" as const }),
              }),
            ),
            Layer.succeed(VpsRelay.VpsRelayConnectionSink, { accept: () => {} }),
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
