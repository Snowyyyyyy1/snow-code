import type { VpsRelayHeldHook } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { WebhookDeliveryResult } from "../scheduledTasks/webhookDelivery.ts";
import {
  decodeHeldHook,
  drainHeldHooksOnce,
  VpsRelayHookRequestError,
  type HeldHooksClient,
} from "./heldHooks.ts";

const heldHook = (deliveryId: string, overrides?: Partial<VpsRelayHeldHook>): VpsRelayHeldHook => ({
  deliveryId,
  receivedAt: "2026-01-01T00:00:00.000Z",
  method: "POST",
  hookId: "hook-one",
  rawHookId: "hook-one",
  rawToken: encodeURIComponent(`token-${deliveryId}`),
  query: "",
  headers: { "content-type": "application/json" },
  bodyBase64: Buffer.from("{}").toString("base64"),
  ...overrides,
});

const accepted: WebhookDeliveryResult = {
  _tag: "accepted",
  deliveryId: "delivery" as never,
  outcome: "accepted",
};

/** A client scripted in memory; `hooks` shrinks as acks land, as the relay's inbox does. */
const scriptedClient = (input: {
  readonly hooks: Array<VpsRelayHeldHook>;
  readonly failNextAck?: { count: number };
  readonly timeline?: Array<string>;
}) => {
  const acks: Array<string> = [];
  let pulls = 0;
  const client: HeldHooksClient = {
    pull: (limit) =>
      Effect.sync(() => {
        pulls += 1;
        input.timeline?.push(`pull:${limit}`);
        return { hooks: input.hooks.slice(0, limit) };
      }),
    ack: (deliveryId) =>
      Effect.gen(function* () {
        input.timeline?.push(`ack:${deliveryId}`);
        if (input.failNextAck !== undefined && input.failNextAck.count > 0) {
          input.failNextAck.count -= 1;
          return yield* new VpsRelayHookRequestError({ operation: "ack", problem: "unreachable" });
        }
        acks.push(deliveryId);
        const index = input.hooks.findIndex((hook) => hook.deliveryId === deliveryId);
        if (index >= 0) input.hooks.splice(index, 1);
      }),
  };
  return { client, acks, pulls: () => pulls };
};

describe("decodeHeldHook", () => {
  it("decodes the raw segments itself and passes exact body bytes", () => {
    const body = JSON.stringify({ zen: "Keep it logically awesome." });
    const hook = heldHook("d1", {
      hookId: "wrong-relay-decode",
      rawHookId: "hook%2Fone",
      rawToken: "tok%2Fen",
      bodyBase64: Buffer.concat([Buffer.from(body), Buffer.from([0, 255])]).toString("base64"),
    });
    const decoded = decodeHeldHook(hook);
    expect(decoded?.hookId).toBe("hook/one");
    expect(decoded?.token).toBe("tok/en");
    expect(decoded?.relayDeliveryId).toBe("d1");
    expect(decoded?.receivedAt).toBe(hook.receivedAt);
    expect(decoded?.untrustedRelay).toBe(true);
    const text = new TextDecoder().decode(decoded?.body);
    expect(text.startsWith(body)).toBe(true);
    expect(decoded?.bodyText).toBe(text);
  });

  it("drops ambient and relay-internal headers", () => {
    const hook = heldHook("d1", {
      headers: {
        "content-type": "application/json",
        cookie: "session=secret",
        "x-t3-relay-delivery-id": "spoofed",
        host: "example.com",
        "X-GitHub-Event": "push",
      },
    });
    expect(decodeHeldHook(hook)?.headers).toEqual({
      "content-type": "application/json",
      "x-github-event": "push",
    });
  });

  it("rejects malformed percent encoding and base64", () => {
    expect(decodeHeldHook(heldHook("d1", { rawToken: "%zz" }))).toBeUndefined();
    expect(decodeHeldHook(heldHook("d1", { rawHookId: "%zz" }))).toBeUndefined();
    expect(decodeHeldHook(heldHook("d1", { bodyBase64: "not!base64!" }))).toBeUndefined();
  });
});

describe("drainHeldHooksOnce", () => {
  it.effect("delivers in pull order and acks each hook before the next delivery", () =>
    Effect.gen(function* () {
      const hooks = [heldHook("d1"), heldHook("d2")];
      const timeline: Array<string> = [];
      const { client } = scriptedClient({ hooks, timeline });
      const deliver = (request: { readonly relayDeliveryId?: string }) => {
        timeline.push(`deliver:${request.relayDeliveryId}`);
        return Effect.succeed(accepted);
      };

      const result = yield* drainHeldHooksOnce({ client, deliver });
      expect(result._tag).toBe("empty");
      expect(timeline).toEqual([
        "pull:20",
        "deliver:d1",
        "ack:d1",
        "deliver:d2",
        "ack:d2",
        "pull:20",
      ]);
    }),
  );

  it.effect("stops without acking when the local outcome is busy, then redelivers", () =>
    Effect.gen(function* () {
      const hooks = [heldHook("d1"), heldHook("d2")];
      const { client, acks } = scriptedClient({ hooks });
      const delivered: Array<string> = [];
      let first = true;
      const deliver = (request: { readonly relayDeliveryId?: string }) => {
        delivered.push(request.relayDeliveryId ?? "");
        if (first) {
          first = false;
          return Effect.succeed({ _tag: "busy" as const });
        }
        return Effect.succeed(accepted);
      };

      // The busy pass delivers nothing after d1 and acks nothing.
      const retried = yield* drainHeldHooksOnce({ client, deliver });
      expect(retried).toEqual({ _tag: "retry", reason: "local" });
      expect(delivered).toEqual(["d1"]);
      expect(acks).toEqual([]);

      // The next pass redelivers d1, then reaches d2.
      const drained = yield* drainHeldHooksOnce({ client, deliver });
      expect(drained._tag).toBe("empty");
      expect(delivered).toEqual(["d1", "d1", "d2"]);
      expect(acks).toEqual(["d1", "d2"]);
    }),
  );

  it.effect("acks a redelivered hook whose duplicate outcome is definitive", () =>
    Effect.gen(function* () {
      // The first pass accepts d1 locally but the ack is lost, as in a crash after acceptance.
      const hooks = [heldHook("d1")];
      const failNextAck = { count: 1 };
      const { client, acks } = scriptedClient({ hooks, failNextAck });
      const delivered: Array<string> = [];
      const deliver = (request: { readonly relayDeliveryId?: string }) => {
        delivered.push(request.relayDeliveryId ?? "");
        return Effect.succeed(
          delivered.length === 1 ? accepted : { ...accepted, outcome: "duplicate" as const },
        );
      };

      const lost = yield* drainHeldHooksOnce({ client, deliver });
      expect(lost._tag).toBe("retry");
      expect(acks).toEqual([]);
      expect(hooks).toHaveLength(1);

      const drained = yield* drainHeldHooksOnce({ client, deliver });
      expect(drained._tag).toBe("empty");
      expect(delivered).toEqual(["d1", "d1"]);
      expect(acks).toEqual(["d1"]);
    }),
  );

  it.effect("acks a wrong-token hook because not_found is definitive", () =>
    Effect.gen(function* () {
      const hooks = [heldHook("d1", { rawToken: encodeURIComponent("wrong") })];
      const { client, acks } = scriptedClient({ hooks });
      const deliver = () => Effect.succeed({ _tag: "not_found" as const });
      const result = yield* drainHeldHooksOnce({ client, deliver });
      expect(result._tag).toBe("empty");
      expect(acks).toEqual(["d1"]);
    }),
  );

  it.effect("acks a malformed hook as a definitive invalid request without delivering it", () =>
    Effect.gen(function* () {
      const hooks = [heldHook("d1", { rawToken: "%zz" }), heldHook("d2")];
      const { client, acks } = scriptedClient({ hooks });
      const delivered: Array<string> = [];
      const deliver = (request: { readonly relayDeliveryId?: string }) => {
        delivered.push(request.relayDeliveryId ?? "");
        return Effect.succeed(accepted);
      };
      const result = yield* drainHeldHooksOnce({ client, deliver });
      expect(result._tag).toBe("empty");
      // d1 never reaches delivery, but its ack still frees the relay's inbox.
      expect(delivered).toEqual(["d2"]);
      expect(acks).toEqual(["d1", "d2"]);
    }),
  );

  it.effect("does not ack when the delivery outcome is rate limited or an error", () =>
    Effect.gen(function* () {
      for (const outcome of [
        { _tag: "rate_limited", outcome: "queue_full" },
        { _tag: "error" },
      ] as const) {
        const hooks = [heldHook("d1")];
        const { client, acks } = scriptedClient({ hooks });
        const deliver = () => Effect.succeed(outcome as WebhookDeliveryResult);
        const result = yield* drainHeldHooksOnce({ client, deliver });
        expect(result).toEqual({ _tag: "retry", reason: "local" });
        expect(acks).toEqual([]);
      }
    }),
  );

  it.effect("stops the pass when the relay itself cannot be pulled", () =>
    Effect.gen(function* () {
      const client: HeldHooksClient = {
        pull: () =>
          Effect.fail(new VpsRelayHookRequestError({ operation: "pull", problem: "unreachable" })),
        ack: () => Effect.void,
      };
      const result = yield* drainHeldHooksOnce({ client, deliver: () => Effect.succeed(accepted) });
      expect(result).toEqual({
        _tag: "retry",
        reason: "relay",
        error: new VpsRelayHookRequestError({ operation: "pull", problem: "unreachable" }),
      });
    }),
  );
});
