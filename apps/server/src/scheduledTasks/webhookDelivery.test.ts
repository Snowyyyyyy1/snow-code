import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { ScheduledTaskService, type WebhookTriggerResult } from "./ScheduledTaskService.ts";
import * as WebhookDelivery from "./webhookDelivery.ts";

const baseRequest = {
  method: "POST",
  hookId: "scheduled-task:hook",
  token: "token",
  query: "",
  headers: { "content-type": "application/json" },
  body: new TextEncoder().encode("{}"),
  bodyText: "{}",
} as const;

const makeLayer = (input: {
  readonly triggerWebhook: (
    request: Parameters<ScheduledTaskService["Service"]["triggerWebhook"]>[0],
  ) => Effect.Effect<WebhookTriggerResult>;
  readonly deliverWorkflow?: () => Effect.Effect<Option.Option<{ runId: string }>>;
}) =>
  WebhookDelivery.layer.pipe(
    Layer.provide(Layer.mock(ScheduledTaskService)({ triggerWebhook: input.triggerWebhook })),
    Layer.provide(
      Layer.mock(Workflows.Workflows)({
        deliver: input.deliverWorkflow ?? (() => Effect.succeedSome({ runId: "run-1" })),
      }),
    ),
    Layer.provide(ManagedPolicy.layerTest()),
  );

describe("WebhookDelivery", () => {
  it.effect("requires a signature for scheduled hooks carried by an untrusted relay", () =>
    Effect.gen(function* () {
      let requireSignature: boolean | undefined;
      const layer = makeLayer({
        triggerWebhook: (request) =>
          Effect.sync(() => {
            requireSignature = request.requireSignature;
            return { _tag: "not_found" as const };
          }),
      });
      const delivery = yield* WebhookDelivery.WebhookDelivery.pipe(Effect.provide(layer));
      const result = yield* delivery.deliver({
        ...baseRequest,
        relayDeliveryId: "relay-1",
        untrustedRelay: true,
      });
      expect(result).toEqual({ _tag: "not_found" });
      expect(requireSignature).toBe(true);
    }),
  );

  it.effect("requires a signature for an untrusted relay even without inbox metadata", () =>
    Effect.gen(function* () {
      let requireSignature: boolean | undefined;
      const layer = makeLayer({
        triggerWebhook: (request) =>
          Effect.sync(() => {
            requireSignature = request.requireSignature;
            return { _tag: "not_found" as const };
          }),
      });
      const delivery = yield* WebhookDelivery.WebhookDelivery.pipe(Effect.provide(layer));
      yield* delivery.deliver({ ...baseRequest, untrustedRelay: true });
      expect(requireSignature).toBe(true);
    }),
  );

  it.effect("does not mark managed relay hooks as untrusted", () =>
    Effect.gen(function* () {
      let requireSignature: boolean | undefined;
      const layer = makeLayer({
        triggerWebhook: (request) =>
          Effect.sync(() => {
            requireSignature = request.requireSignature;
            return { _tag: "not_found" as const };
          }),
      });
      const delivery = yield* WebhookDelivery.WebhookDelivery.pipe(Effect.provide(layer));
      yield* delivery.deliver({ ...baseRequest, relayDeliveryId: "managed-1" });
      expect(requireSignature).toBeUndefined();
    }),
  );

  it.effect("rejects workflow hooks carried by an untrusted relay before running them", () =>
    Effect.gen(function* () {
      let calls = 0;
      const layer = makeLayer({
        triggerWebhook: () => Effect.die("scheduled task hook should not be used"),
        deliverWorkflow: () =>
          Effect.sync(() => {
            calls += 1;
            return Option.some({ runId: "run-1" });
          }),
      });
      const delivery = yield* WebhookDelivery.WebhookDelivery.pipe(Effect.provide(layer));
      const result = yield* delivery.deliver({
        ...baseRequest,
        hookId: "wf-test.in",
        relayDeliveryId: "relay-1",
        untrustedRelay: true,
      });
      expect(result).toEqual({ _tag: "rejected_signature" });
      expect(calls).toBe(0);
    }),
  );
});
