import { assert, describe, it } from "@effect/vitest";
import {
  botDispatchedTag,
  BotId,
  botThreadTag,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type PushGatewayAlertRequest,
  type PushGatewayAlertResult,
} from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as DirectPush from "./DirectPush.ts";

const THREAD_ID = ThreadId.make("thread-1");
const BOT_ID = BotId.make("7d0c1a52-1111-4a8e-9f0e-2b1c3d4e5f60");
const TOKEN_A = "aa".repeat(32);
const TOKEN_B = "bb".repeat(32);

const GATEWAY_TOKEN = "host-token-for-tests-0123456789";

function state(phase: RelayAgentActivityState["phase"]): RelayAgentActivityState {
  return {
    environmentId: EnvironmentId.make("env-1"),
    threadId: THREAD_ID,
    projectTitle: "Snow Code",
    threadTitle: "Fix the login bug",
    phase,
    headline: phase === "completed" ? "Agent finished" : "Approval needed",
    modelTitle: "claude-opus-5-5",
    // TestClock starts at the epoch, so this reads as fresh.
    updatedAt: "1970-01-01T00:00:00.000Z",
    deepLink: "/threads/env-1/thread-1",
  };
}

const register = (token: string, apsEnvironment: "sandbox" | "production") => ({
  deviceId: `device-${token.slice(0, 2)}`,
  label: "iPhone",
  platform: "ios" as const,
  pushToken: token,
  bundleId: "moe.snw.snowcode",
  apsEnvironment,
});

interface SentAlert {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: PushGatewayAlertRequest;
}

function makeHarness(options: {
  readonly withGateway?: boolean;
  /** This many requests fail as if the connection dropped before the gateway answered. */
  readonly dropFirst?: number;
  readonly respond: (body: PushGatewayAlertRequest) => PushGatewayAlertResult;
  readonly respondLiveActivityDevice?: (body: unknown) => unknown;
  readonly shell?:
    | Partial<OrchestrationV2ThreadShell>
    | (() => Partial<OrchestrationV2ThreadShell> | null);
}) {
  const stored = new Map<string, Uint8Array>(
    options.withGateway === false
      ? []
      : [
          [DirectPush.PUSH_GATEWAY_URL_SECRET, new TextEncoder().encode("https://push.example\n")],
          [DirectPush.PUSH_GATEWAY_TOKEN_SECRET, new TextEncoder().encode(GATEWAY_TOKEN)],
        ],
  );
  const sent: Array<SentAlert> = [];
  let dropped = 0;
  const gateway = HttpClient.make((request) =>
    Effect.suspend(() => {
      if (dropped < (options.dropFirst ?? 0)) {
        dropped += 1;
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: "socket hang up" }),
          }),
        );
      }
      const body = JSON.parse(
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}",
      ) as PushGatewayAlertRequest;
      sent.push({ url: request.url, authorization: request.headers.authorization, body });
      const responseBody =
        request.url.endsWith("/v1/live-activities/devices") && options.respondLiveActivityDevice
          ? options.respondLiveActivityDevice(body)
          : options.respond(body);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(responseBody), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    }),
  );
  const layer = DirectPush.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
          set: (name, value) => Effect.sync(() => void stored.set(name, value)),
          remove: (name) => Effect.sync(() => void stored.delete(name)),
        }),
        Layer.succeed(HttpClient.HttpClient)(gateway),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed(
              (typeof options.shell === "function"
                ? options.shell()
                : (options.shell ?? null)) as OrchestrationV2ThreadShell | null,
            ),
        }),
        Layer.mock(BotStore.BotStore)({
          get: () => Effect.succeed({ displayName: "Lumi" } as never),
        }),
      ),
    ),
  );
  const storedDevices = () => {
    const bytes = stored.get("direct-push-devices");
    return bytes === undefined
      ? []
      : (JSON.parse(new TextDecoder().decode(bytes)) as Array<{
          readonly pushToken: string;
          readonly apsEnvironment: string;
        }>);
  };
  return { layer, sent, storedDevices };
}

const delivered = (body: PushGatewayAlertRequest): PushGatewayAlertResult => ({
  outcome: "delivered",
  apsEnvironment: body.apsEnvironment,
  reason: null,
});

describe("DirectPush", () => {
  it.effect(
    "asks the gateway once per phone per move into approval and forgets a dead token",
    () => {
      const harness = makeHarness({
        respond: (body) =>
          body.deviceToken === TOKEN_B
            ? { outcome: "unregister", apsEnvironment: body.apsEnvironment, reason: "Unregistered" }
            : delivered(body),
      });
      return Effect.gen(function* () {
        const push = yield* DirectPush.DirectPush;
        assert.deepEqual(yield* push.registerDevice(register(TOKEN_A, "sandbox")), {
          delivery: "ready",
        });
        yield* push.registerDevice(register(TOKEN_B, "sandbox"));
        assert.isTrue(yield* push.isActive);

        yield* push.publish(THREAD_ID, state("running"));
        assert.equal(harness.sent.length, 0);
        yield* push.publish(THREAD_ID, state("waiting_for_approval"));
        assert.deepEqual(
          harness.sent.map(({ url, authorization }) => [url, authorization]),
          [
            ["https://push.example/v1/alerts", `Bearer ${GATEWAY_TOKEN}`],
            ["https://push.example/v1/alerts", `Bearer ${GATEWAY_TOKEN}`],
          ],
        );
        assert.deepEqual(harness.sent[0]?.body, {
          deviceToken: TOKEN_A,
          bundleId: "moe.snw.snowcode",
          apsEnvironment: "sandbox",
          alert: {
            title: "Fix the login bug",
            body: "Approval needed · Snow Code",
            environmentId: "env-1",
            threadId: "thread-1",
            deepLink: "/threads/env-1/thread-1",
            category: "T3_APPROVAL",
            collapseId: "thread:thread-1",
          },
        });
        assert.deepEqual(
          harness.storedDevices().map((device) => device.pushToken),
          [TOKEN_A],
        );

        yield* push.publish(THREAD_ID, state("waiting_for_approval"));
        assert.equal(harness.sent.length, 2);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "tags approval alerts for lock-screen actions and retires them once the request is answered elsewhere",
    () => {
      let pendingRuntimeRequest: OrchestrationV2ThreadShell["pendingRuntimeRequest"] = {
        id: RuntimeRequestId.make("req-1"),
        kind: "permission",
        createdAt: DateTime.makeUnsafe(0),
      };
      const harness = makeHarness({
        respond: delivered,
        shell: () => ({ pendingRuntimeRequest }),
      });
      return Effect.gen(function* () {
        const push = yield* DirectPush.DirectPush;
        yield* push.registerDevice(register(TOKEN_A, "sandbox"));
        yield* push.publish(THREAD_ID, state("running"));
        yield* push.publish(THREAD_ID, state("waiting_for_approval"));
        assert.equal(harness.sent.length, 1);
        assert.deepEqual(harness.sent[0]?.body.alert, {
          title: "Fix the login bug",
          body: "Approval needed · Snow Code",
          environmentId: "env-1",
          threadId: "thread-1",
          deepLink: "/threads/env-1/thread-1",
          category: "T3_APPROVAL",
          collapseId: "req:req-1",
          requestId: "req-1",
        });

        // Answered on another surface: the pending request clears and the alert is retired.
        pendingRuntimeRequest = null;
        yield* push.publish(THREAD_ID, state("running"));
        assert.equal(harness.sent.length, 2);
        assert.deepEqual(harness.sent[1]?.body.alert, {
          title: "",
          body: "",
          environmentId: "env-1",
          threadId: "thread-1",
          deepLink: "/threads/env-1/thread-1",
          collapseId: "req:req-1",
          retire: true,
        });

        // Nothing left outstanding: further publishes send nothing.
        yield* push.publish(THREAD_ID, state("running"));
        assert.equal(harness.sent.length, 2);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("retires a delivered reply alert when the thread is read on another surface", () => {
    let lastVisitedAt: OrchestrationV2ThreadShell["lastVisitedAt"] = null;
    const harness = makeHarness({
      respond: delivered,
      shell: () => ({ lastVisitedAt }),
    });
    return Effect.gen(function* () {
      const push = yield* DirectPush.DirectPush;
      yield* push.registerDevice(register(TOKEN_A, "sandbox"));
      yield* push.publish(THREAD_ID, state("running"));
      yield* push.publish(THREAD_ID, state("completed"));
      assert.equal(harness.sent.length, 1);
      assert.equal(harness.sent[0]?.body.alert.category, "T3_THREAD_REPLY");
      assert.equal(harness.sent[0]?.body.alert.collapseId, "thread:thread-1");

      // A desktop visit after the alert was sent retires it silently.
      lastVisitedAt = DateTime.makeUnsafe(60_000);
      yield* push.publish(THREAD_ID, state("completed"));
      assert.equal(harness.sent.length, 2);
      assert.equal(harness.sent[1]?.body.alert.retire, true);
      assert.equal(harness.sent[1]?.body.alert.collapseId, "thread:thread-1");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps the APNs environment the gateway found for a development build", () => {
    const harness = makeHarness({
      respond: () => ({ outcome: "delivered", apsEnvironment: "sandbox", reason: null }),
    });
    return Effect.gen(function* () {
      const push = yield* DirectPush.DirectPush;
      yield* push.registerDevice(register(TOKEN_A, "production"));
      yield* push.publish(THREAD_ID, state("running"));
      yield* push.publish(THREAD_ID, state("completed"));
      assert.equal(harness.sent[0]?.body.apsEnvironment, "production");
      assert.deepEqual(
        harness.storedDevices().map((device) => device.apsEnvironment),
        ["sandbox"],
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reads a bot thread's completion as the bot's reply", () => {
    const harness = makeHarness({
      respond: delivered,
      shell: {
        tags: [botThreadTag(BOT_ID)],
        latestVisibleMessage: {
          role: "assistant",
          text: "Here is   the\nsummary you asked for.",
        } as OrchestrationV2ThreadShell["latestVisibleMessage"],
      },
    });
    return Effect.gen(function* () {
      const push = yield* DirectPush.DirectPush;
      yield* push.registerDevice(register(TOKEN_A, "sandbox"));
      yield* push.publish(THREAD_ID, state("running"));
      yield* push.publish(THREAD_ID, state("completed"));
      assert.equal(harness.sent[0]?.body.alert.title, "Lumi");
      assert.equal(harness.sent[0]?.body.alert.body, "Here is the summary you asked for.");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "sends a dispatched project thread's completion under the thread title, not the bot name",
    () => {
      const harness = makeHarness({
        respond: delivered,
        shell: {
          tags: [botDispatchedTag(BOT_ID)],
          latestVisibleMessage: {
            role: "assistant",
            text: "Tests pass.",
          } as OrchestrationV2ThreadShell["latestVisibleMessage"],
        },
      });
      return Effect.gen(function* () {
        const push = yield* DirectPush.DirectPush;
        yield* push.registerDevice(register(TOKEN_A, "sandbox"));
        yield* push.publish(THREAD_ID, state("running"));
        yield* push.publish(THREAD_ID, state("completed"));
        assert.equal(harness.sent[0]?.body.alert.title, "Fix the login bug");
        assert.equal(harness.sent[0]?.body.alert.body, "Tests pass.");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("tries the gateway again after a dropped connection", () => {
    const harness = makeHarness({ dropFirst: 2, respond: delivered });
    return Effect.gen(function* () {
      const push = yield* DirectPush.DirectPush;
      yield* push.registerDevice(register(TOKEN_A, "sandbox"));
      yield* push.publish(THREAD_ID, state("running"));
      const publishing = yield* push.publish(THREAD_ID, state("completed")).pipe(Effect.forkChild);
      yield* TestClock.adjust("4 seconds");
      yield* Fiber.join(publishing);
      assert.equal(harness.sent.length, 1);
      assert.deepEqual(
        harness.storedDevices().map((device) => device.pushToken),
        [TOKEN_A],
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps the phone but reports missing credentials until the gateway is set up", () => {
    const harness = makeHarness({ withGateway: false, respond: delivered });
    return Effect.gen(function* () {
      const push = yield* DirectPush.DirectPush;
      assert.deepEqual(yield* push.registerDevice(register(TOKEN_A, "sandbox")), {
        delivery: "missing-credentials",
      });
      assert.isFalse(yield* push.isActive);
      yield* push.unregisterDevice({ deviceId: "device-aa" });
      assert.deepEqual(harness.storedDevices(), []);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "forwards Live Activity tokens, returns scoped deviceToken (never host token), reports states, and heartbeats active threads",
    () => {
      const scopedDeviceToken = "lad1.eyJkZXZpY2VJZCI6ImlwaG9uZS1sYSJ9.scoped-mac-signature";
      const harness = makeHarness({
        respond: delivered,
        respondLiveActivityDevice: () => ({ ok: true, deviceToken: scopedDeviceToken }),
      });
      const pushToStartToken = "11".repeat(40);
      const updateToken = "22".repeat(40);
      return Effect.gen(function* () {
        const push = yield* DirectPush.DirectPush;
        assert.deepEqual(
          yield* push.registerLiveActivity({
            deviceId: "iphone-la",
            bundleId: "moe.snw.snowcode",
            apsEnvironment: "production",
            enabled: true,
            pushToStartToken,
            activityId: "act-1",
            updateToken,
          }),
          {
            delivery: "ready",
            gatewayConfig: {
              liveActivityDevicesUrl: "https://push.example/v1/live-activities/devices",
              bearerToken: scopedDeviceToken,
            },
          },
        );
        assert.isTrue(yield* push.isActive);
        assert.equal(harness.sent[0]?.url, "https://push.example/v1/live-activities/devices");

        yield* push.publish(THREAD_ID, state("running"));
        assert.equal(harness.sent[1]?.url, "https://push.example/v1/live-activities/state");

        // Identical state is deduplicated.
        yield* push.publish(THREAD_ID, state("running"));
        assert.equal(harness.sent.length, 2);

        // Heartbeat refreshes active non-terminal threads at the gateway.
        yield* push.heartbeat;
        assert.equal(harness.sent.length, 3);
        assert.equal(harness.sent[2]?.url, "https://push.example/v1/live-activities/state");

        // Completing clears it from active heartbeat set and reports terminal state.
        yield* push.publish(THREAD_ID, state("completed"));
        assert.equal(harness.sent.length, 4);
        yield* push.heartbeat;
        assert.equal(harness.sent.length, 4);

        // Disabling Live Activity removes local state and notifies gateway without returning gatewayConfig.
        assert.deepEqual(
          yield* push.registerLiveActivity({
            deviceId: "iphone-la",
            bundleId: "moe.snw.snowcode",
            apsEnvironment: "production",
            enabled: false,
          }),
          { delivery: "ready" },
        );
        assert.isFalse(yield* push.isActive);
        assert.equal(harness.sent[4]?.url, "https://push.example/v1/live-activities/devices");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "omits gatewayConfig when an older gateway does not return a scoped deviceToken",
    () => {
      const harness = makeHarness({
        respond: delivered,
        respondLiveActivityDevice: () => ({ ok: true }),
      });
      return Effect.gen(function* () {
        const push = yield* DirectPush.DirectPush;
        const result = yield* push.registerLiveActivity({
          deviceId: "iphone-legacy",
          bundleId: "moe.snw.snowcode",
          apsEnvironment: "production",
          enabled: true,
          pushToStartToken: "11".repeat(40),
        });
        assert.deepEqual(result, { delivery: "ready" });
      }).pipe(Effect.provide(harness.layer));
    },
  );
});
