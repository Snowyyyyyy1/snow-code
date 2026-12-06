import {
  botIdFromThreadTags,
  DirectPushApsEnvironment,
  DirectPushError,
  PUSH_GATEWAY_ALERTS_PATH,
  PushGatewayAlertResult,
  type DirectPushRegisterDeviceInput,
  type DirectPushRegisterDeviceResult,
  type DirectPushUnregisterDeviceInput,
  type PushGatewayAlert,
  type ThreadId,
} from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { directPushAlertFor } from "./directPushAlerts.ts";

/**
 * The owner puts these in the server's secrets directory as `<name>.bin` (mode 600): the push
 * gateway's origin, such as `https://push.snw.moe`, and this host's token for it. The gateway
 * (`infra/push-gateway`) holds the APNs Auth Key; hosts never do.
 */
export const PUSH_GATEWAY_URL_SECRET = "push-gateway-url";
export const PUSH_GATEWAY_TOKEN_SECRET = "push-gateway-token";
const DEVICES_SECRET = "direct-push-devices";

// A gateway configured while the server runs is picked up on the next registration, or after this long.
const CREDENTIALS_RECHECK_MS = 60_000;
const GATEWAY_REQUEST_TIMEOUT = Duration.seconds(30);
// A request that fails before the gateway answers is retried; an answer of any status is not.
const GATEWAY_CONNECT_RETRY = Schedule.spaced(Duration.seconds(2));
const GATEWAY_CONNECT_RETRIES = 2;

interface PushGateway {
  readonly alertsUrl: string;
  readonly token: string;
}

class PushGatewayRequestError extends Schema.TaggedError<PushGatewayRequestError>()(
  "PushGatewayRequestError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

const StoredDevice = Schema.Struct({
  deviceId: Schema.String,
  label: Schema.String,
  pushToken: Schema.String,
  bundleId: Schema.String,
  apsEnvironment: DirectPushApsEnvironment,
});
type StoredDevice = typeof StoredDevice.Type;
const StoredDevicesJson = Schema.fromJsonString(Schema.Array(StoredDevice));
const decodeStoredDevices = Schema.decodeUnknownOption(StoredDevicesJson);
const encodeStoredDevices = Schema.encodeSync(StoredDevicesJson);

/**
 * The host-side sender for phones without a T3 account. AgentAwarenessRelay hands it every thread
 * state it publishes; this service turns phase changes into APNs alerts for the registered phones.
 */
export class DirectPush extends Context.Service<
  DirectPush,
  {
    readonly registerDevice: (
      input: DirectPushRegisterDeviceInput,
    ) => Effect.Effect<DirectPushRegisterDeviceResult, DirectPushError>;
    readonly unregisterDevice: (
      input: DirectPushUnregisterDeviceInput,
    ) => Effect.Effect<void, DirectPushError>;
    /** Whether a publish could reach a phone: a device is registered and the gateway is configured. */
    readonly isActive: Effect.Effect<boolean>;
    readonly publish: (
      threadId: ThreadId,
      state: RelayAgentActivityState | null,
    ) => Effect.Effect<void>;
  }
>()("t3/push/DirectPush") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const httpClient = yield* HttpClient.HttpClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const bots = yield* BotStore.BotStore;
  const registryLock = yield* Semaphore.make(1);
  const lastPhaseByThread = new Map<ThreadId, RelayAgentActivityState["phase"] | null>();

  let devices: ReadonlyArray<StoredDevice> | null = null;
  let gateway: PushGateway | null = null;
  let gatewayCheckedAt = Number.NEGATIVE_INFINITY;

  const readSecretString = (name: string) =>
    secrets.get(name).pipe(
      Effect.map((bytes) =>
        Option.isSome(bytes) ? new TextDecoder().decode(bytes.value).trim() : "",
      ),
      Effect.orElseSucceed(() => ""),
    );

  const loadGateway = Effect.fnUntraced(function* (force: boolean) {
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    if (!force && (gateway !== null || nowMs - gatewayCheckedAt < CREDENTIALS_RECHECK_MS)) {
      return gateway;
    }
    gatewayCheckedAt = nowMs;
    const [origin, token] = yield* Effect.all([
      readSecretString(PUSH_GATEWAY_URL_SECRET),
      readSecretString(PUSH_GATEWAY_TOKEN_SECRET),
    ]);
    const alertsUrl = URL.canParse(PUSH_GATEWAY_ALERTS_PATH, origin)
      ? new URL(PUSH_GATEWAY_ALERTS_PATH, origin).href
      : null;
    gateway = alertsUrl !== null && token ? { alertsUrl, token } : null;
    return gateway;
  });

  const loadDevices = Effect.gen(function* () {
    if (devices !== null) return devices;
    const stored = yield* secrets.get(DEVICES_SECRET).pipe(
      Effect.map((bytes) =>
        Option.isSome(bytes)
          ? Option.getOrElse(
              decodeStoredDevices(new TextDecoder().decode(bytes.value)),
              () => [] as ReadonlyArray<StoredDevice>,
            )
          : [],
      ),
      Effect.mapError((cause) => new DirectPushError({ reason: "persistence", cause })),
    );
    devices = stored;
    return stored;
  });

  const saveDevices = (next: ReadonlyArray<StoredDevice>) =>
    (next.length === 0
      ? secrets.remove(DEVICES_SECRET)
      : secrets.set(DEVICES_SECRET, new TextEncoder().encode(encodeStoredDevices(next)))
    ).pipe(
      Effect.mapError((cause) => new DirectPushError({ reason: "persistence", cause })),
      Effect.tap(() =>
        Effect.sync(() => {
          devices = next;
        }),
      ),
    );

  const updateDevices = (
    change: (current: ReadonlyArray<StoredDevice>) => ReadonlyArray<StoredDevice>,
  ) =>
    registryLock.withPermit(
      Effect.gen(function* () {
        const current = yield* loadDevices;
        yield* saveDevices(change(current));
      }),
    );

  const registerDevice: DirectPush["Service"]["registerDevice"] = Effect.fn(
    "DirectPush.registerDevice",
  )(function* (input) {
    const device: StoredDevice = {
      deviceId: input.deviceId,
      label: input.label,
      pushToken: input.pushToken.toLowerCase(),
      bundleId: input.bundleId,
      apsEnvironment: input.apsEnvironment,
    };
    // A reinstalled app keeps its token under a new device id; one token gets one entry.
    yield* updateDevices((current) => [
      ...current.filter(
        (entry) => entry.deviceId !== device.deviceId && entry.pushToken !== device.pushToken,
      ),
      device,
    ]);
    const configured = yield* loadGateway(true);
    return { delivery: configured === null ? "missing-credentials" : "ready" } as const;
  });

  const unregisterDevice: DirectPush["Service"]["unregisterDevice"] = Effect.fn(
    "DirectPush.unregisterDevice",
  )(function* (input) {
    yield* updateDevices((current) => current.filter((entry) => entry.deviceId !== input.deviceId));
  });

  const isActive: DirectPush["Service"]["isActive"] = Effect.gen(function* () {
    const registered = yield* loadDevices.pipe(Effect.orElseSucceed(() => []));
    if (registered.length === 0) return false;
    return (yield* loadGateway(false)) !== null;
  });

  const forgetDevice = (device: StoredDevice, reason: string) =>
    updateDevices((current) =>
      current.filter((entry) => entry.pushToken !== device.pushToken),
    ).pipe(
      Effect.andThen(
        Effect.logInfo("direct push device forgotten", { deviceId: device.deviceId, reason }),
      ),
      Effect.catch((error) =>
        Effect.logWarning("direct push device could not be forgotten", {
          deviceId: device.deviceId,
          error: error.message,
        }),
      ),
    );

  const rememberEnvironment = (device: StoredDevice, apsEnvironment: DirectPushApsEnvironment) =>
    updateDevices((current) =>
      current.map((entry) =>
        entry.pushToken === device.pushToken ? { ...entry, apsEnvironment } : entry,
      ),
    ).pipe(Effect.ignore);

  /** One alert to one phone. The gateway retries in the other APNs environment itself. */
  const requestGateway = Effect.fnUntraced(
    function* (target: PushGateway, device: StoredDevice, alert: PushGatewayAlert) {
      const response = yield* httpClient
        .execute(
          HttpClientRequest.post(target.alertsUrl).pipe(
            HttpClientRequest.bearerToken(target.token),
            HttpClientRequest.bodyJsonUnsafe({
              deviceToken: device.pushToken,
              bundleId: device.bundleId,
              apsEnvironment: device.apsEnvironment,
              alert,
            }),
          ),
        )
        .pipe(
          Effect.retry({ schedule: GATEWAY_CONNECT_RETRY, times: GATEWAY_CONNECT_RETRIES }),
          Effect.mapError(
            (cause) =>
              new PushGatewayRequestError({
                detail: "The push gateway could not be reached.",
                cause,
              }),
          ),
        );
      if (response.status < 200 || response.status >= 300) {
        return yield* new PushGatewayRequestError({
          detail: `The push gateway answered ${response.status}.`,
        });
      }
      return yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(PushGatewayAlertResult)),
        Effect.mapError(
          (cause) =>
            new PushGatewayRequestError({
              detail: "The push gateway sent a reply this host cannot read.",
              cause,
            }),
        ),
      );
    },
    Effect.timeoutOrElse({
      duration: GATEWAY_REQUEST_TIMEOUT,
      orElse: () =>
        Effect.fail(new PushGatewayRequestError({ detail: "The push gateway did not answer." })),
    }),
  );

  const deliver = Effect.fnUntraced(function* (
    target: PushGateway,
    device: StoredDevice,
    alert: PushGatewayAlert,
  ) {
    const result = yield* requestGateway(target, device, alert);
    switch (result.outcome) {
      case "delivered":
        if (result.apsEnvironment !== device.apsEnvironment) {
          yield* rememberEnvironment(device, result.apsEnvironment);
        }
        yield* Effect.logInfo("direct push delivered", {
          deviceId: device.deviceId,
          threadId: alert.threadId,
          apsEnvironment: result.apsEnvironment,
        });
        return;
      case "unregister":
        yield* forgetDevice(device, result.reason ?? "unregistered");
        return;
      case "failed":
        yield* Effect.logWarning("direct push delivery failed", {
          deviceId: device.deviceId,
          reason: result.reason,
        });
    }
  });

  const enrichAlert = Effect.fnUntraced(function* (
    threadId: ThreadId,
    alertInput: Parameters<typeof directPushAlertFor>[0],
  ) {
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const botId = botIdFromThreadTags(shell?.tags);
    const botName =
      botId === undefined
        ? null
        : yield* bots.get(botId).pipe(
            Effect.map((bot) => bot.displayName),
            Effect.orElseSucceed(() => null),
          );
    const latest = shell?.latestVisibleMessage;
    const replyText = latest?.role === "assistant" ? latest.text : null;
    return directPushAlertFor({ ...alertInput, botName, replyText });
  });

  const publish: DirectPush["Service"]["publish"] = Effect.fn("DirectPush.publish")(
    function* (threadId, state) {
      const previousPhase = lastPhaseByThread.has(threadId)
        ? (lastPhaseByThread.get(threadId) ?? null)
        : undefined;
      lastPhaseByThread.set(threadId, state?.phase ?? null);
      const alertInput = {
        previousPhase,
        state,
        nowMs: (yield* DateTime.now).epochMilliseconds,
        botName: null,
        replyText: null,
      };
      // Cheap check first: only a real phase change reads the thread and the bot.
      if (directPushAlertFor(alertInput) === null) return;
      const target = yield* loadGateway(false);
      const registered = yield* loadDevices.pipe(Effect.orElseSucceed(() => []));
      if (target === null || registered.length === 0) return;
      const alert = yield* enrichAlert(threadId, alertInput);
      if (alert === null) return;
      yield* Effect.forEach(
        registered,
        (device) =>
          deliver(target, device, alert).pipe(
            Effect.catch((error) =>
              Effect.logWarning("direct push request failed", {
                deviceId: device.deviceId,
                error: error.message,
                cause:
                  error._tag === "PushGatewayRequestError" ? String(error.cause ?? "") : undefined,
              }),
            ),
          ),
        { concurrency: 4, discard: true },
      );
    },
  );

  return DirectPush.of({ registerDevice, unregisterDevice, isActive, publish });
});

export const layer = Layer.effect(DirectPush, make);
