import {
  botIdFromThreadTags,
  DirectPushApsEnvironment,
  DirectPushError,
  PUSH_GATEWAY_ALERTS_PATH,
  PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH,
  PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH,
  PushGatewayAlertResult,
  PushGatewayLiveActivityDeviceResult,
  type DirectPushRegisterDeviceInput,
  type DirectPushRegisterDeviceResult,
  type DirectPushRegisterLiveActivityInput,
  type DirectPushUnregisterDeviceInput,
  type PushGatewayAlert,
  type PushGatewayLiveActivityThreadState,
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
const LIVE_ACTIVITY_DEVICES_SECRET = "direct-push-live-activities";

// A gateway configured while the server runs is picked up on the next registration, or after this long.
const CREDENTIALS_RECHECK_MS = 60_000;
const GATEWAY_REQUEST_TIMEOUT = Duration.seconds(30);
// A request that fails before the gateway answers is retried; an answer of any status is not.
const GATEWAY_CONNECT_RETRY = Schedule.spaced(Duration.seconds(2));
const GATEWAY_CONNECT_RETRIES = 2;

interface PushGateway {
  readonly alertsUrl: string;
  readonly liveActivityDevicesUrl: string;
  readonly liveActivityStateUrl: string;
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

const StoredLiveActivityDevice = Schema.Struct({
  deviceId: Schema.String,
  bundleId: Schema.String,
  apsEnvironment: DirectPushApsEnvironment,
  pushToStartToken: Schema.NullOr(Schema.String),
  activityId: Schema.NullOr(Schema.String),
  updateToken: Schema.NullOr(Schema.String),
});
type StoredLiveActivityDevice = typeof StoredLiveActivityDevice.Type;
const StoredLiveActivityDevicesJson = Schema.fromJsonString(Schema.Array(StoredLiveActivityDevice));
const decodeStoredLiveActivityDevices = Schema.decodeUnknownOption(StoredLiveActivityDevicesJson);
const encodeStoredLiveActivityDevices = Schema.encodeSync(StoredLiveActivityDevicesJson);

function toGatewayThreadState(state: RelayAgentActivityState): PushGatewayLiveActivityThreadState {
  return {
    environmentId: state.environmentId,
    threadId: state.threadId,
    ...(state.botId === undefined ? {} : { botId: state.botId }),
    projectTitle: state.projectTitle,
    threadTitle: state.threadTitle,
    modelTitle: state.modelTitle,
    phase: state.phase,
    headline: state.headline,
    updatedAt: state.updatedAt,
    deepLink: state.deepLink,
  };
}

function liveActivityStateSignature(state: RelayAgentActivityState | null): string {
  if (state === null) return "null";
  return JSON.stringify({
    environmentId: state.environmentId,
    botId: state.botId ?? null,
    projectTitle: state.projectTitle,
    threadTitle: state.threadTitle,
    modelTitle: state.modelTitle,
    phase: state.phase,
    headline: state.headline,
    deepLink: state.deepLink,
  });
}

/**
 * The host-side sender for phones without a T3 account. AgentAwarenessRelay hands it every thread
 * state it publishes; this service turns phase changes into APNs alerts and Live Activity updates
 * for registered phones via the configured push gateway.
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
    readonly registerLiveActivity: (
      input: DirectPushRegisterLiveActivityInput,
    ) => Effect.Effect<DirectPushRegisterDeviceResult, DirectPushError>;
    /** Whether a publish could reach a phone: a device or Live Activity is registered and the gateway is configured. */
    readonly isActive: Effect.Effect<boolean>;
    readonly publish: (
      threadId: ThreadId,
      state: RelayAgentActivityState | null,
    ) => Effect.Effect<void>;
    /** Refreshes active threads at the gateway so long-running work stays within its host TTL. */
    readonly heartbeat: Effect.Effect<void>;
  }
>()("t3/push/DirectPush") {}

/** The alert a phone still shows: one per thread, replaced by the next alert's collapse id. */
interface OutstandingAlert {
  readonly collapseId: string;
  /** Set when the alert answers a pending runtime request; resolved elsewhere retires it. */
  readonly requestId: string | null;
  readonly environmentId: string;
  readonly deepLink: string;
  readonly sentAtMs: number;
}

const approvalCollapseId = (requestId: string) => `req:${requestId}`;
const threadCollapseId = (threadId: string) => `thread:${threadId}`;

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const httpClient = yield* HttpClient.HttpClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const bots = yield* BotStore.BotStore;
  const registryLock = yield* Semaphore.make(1);
  const lastPhaseByThread = new Map<ThreadId, RelayAgentActivityState["phase"] | null>();
  const lastLiveActivitySigByThread = new Map<ThreadId, string>();
  const environmentIdByThread = new Map<ThreadId, string>();
  const activeLiveActivityThreads = new Map<ThreadId, RelayAgentActivityState>();
  const outstandingAlertByThread = new Map<ThreadId, OutstandingAlert>();

  let devices: ReadonlyArray<StoredDevice> | null = null;
  let liveActivityDevices: ReadonlyArray<StoredLiveActivityDevice> | null = null;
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
    gateway =
      alertsUrl !== null && token
        ? {
            alertsUrl,
            liveActivityDevicesUrl: new URL(PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH, origin).href,
            liveActivityStateUrl: new URL(PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH, origin).href,
            token,
          }
        : null;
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

  const loadLiveActivityDevices = Effect.gen(function* () {
    if (liveActivityDevices !== null) return liveActivityDevices;
    const stored = yield* secrets.get(LIVE_ACTIVITY_DEVICES_SECRET).pipe(
      Effect.map((bytes) =>
        Option.isSome(bytes)
          ? Option.getOrElse(
              decodeStoredLiveActivityDevices(new TextDecoder().decode(bytes.value)),
              () => [] as ReadonlyArray<StoredLiveActivityDevice>,
            )
          : [],
      ),
      Effect.mapError((cause) => new DirectPushError({ reason: "persistence", cause })),
    );
    liveActivityDevices = stored;
    return stored;
  });

  const saveLiveActivityDevices = (next: ReadonlyArray<StoredLiveActivityDevice>) =>
    (next.length === 0
      ? secrets.remove(LIVE_ACTIVITY_DEVICES_SECRET)
      : secrets.set(
          LIVE_ACTIVITY_DEVICES_SECRET,
          new TextEncoder().encode(encodeStoredLiveActivityDevices(next)),
        )
    ).pipe(
      Effect.mapError((cause) => new DirectPushError({ reason: "persistence", cause })),
      Effect.tap(() =>
        Effect.sync(() => {
          liveActivityDevices = next;
        }),
      ),
    );

  const updateLiveActivityDevices = (
    change: (
      current: ReadonlyArray<StoredLiveActivityDevice>,
    ) => ReadonlyArray<StoredLiveActivityDevice>,
  ) =>
    registryLock.withPermit(
      Effect.gen(function* () {
        const current = yield* loadLiveActivityDevices;
        yield* saveLiveActivityDevices(change(current));
      }),
    );

  const postGatewayJson = Effect.fnUntraced(
    function* (url: string, token: string, payload: unknown) {
      const response = yield* httpClient
        .execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.bodyJsonUnsafe(payload),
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
      return response;
    },
    Effect.timeoutOrElse({
      duration: GATEWAY_REQUEST_TIMEOUT,
      orElse: () =>
        Effect.fail(new PushGatewayRequestError({ detail: "The push gateway did not answer." })),
    }),
  );

  const decodeLiveActivityDeviceResult = Schema.decodeUnknownOption(
    PushGatewayLiveActivityDeviceResult,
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

  const registerLiveActivity: DirectPush["Service"]["registerLiveActivity"] = Effect.fn(
    "DirectPush.registerLiveActivity",
  )(function* (input) {
    yield* updateLiveActivityDevices((current) => {
      const existing = current.find((entry) => entry.deviceId === input.deviceId);
      const others = current.filter((entry) => entry.deviceId !== input.deviceId);
      if (!input.enabled) return others;
      const pushToStartToken =
        input.pushToStartToken === undefined
          ? (existing?.pushToStartToken ?? null)
          : input.pushToStartToken === null
            ? null
            : input.pushToStartToken.toLowerCase();
      const activityId =
        input.activityId === undefined ? (existing?.activityId ?? null) : input.activityId;
      const updateToken =
        input.updateToken === undefined
          ? (existing?.updateToken ?? null)
          : input.updateToken === null
            ? null
            : input.updateToken.toLowerCase();
      return [
        ...others,
        {
          deviceId: input.deviceId,
          bundleId: input.bundleId,
          apsEnvironment: input.apsEnvironment,
          pushToStartToken,
          activityId,
          updateToken,
        },
      ];
    });
    const configured = yield* loadGateway(true);
    let deviceToken: string | undefined;
    if (configured !== null) {
      deviceToken = yield* postGatewayJson(
        configured.liveActivityDevicesUrl,
        configured.token,
        input,
      ).pipe(
        Effect.flatMap((response) =>
          response.json.pipe(
            Effect.map((body) => {
              const decoded = decodeLiveActivityDeviceResult(body);
              return Option.isSome(decoded) && decoded.value.ok
                ? decoded.value.deviceToken
                : undefined;
            }),
            Effect.orElseSucceed(() => undefined),
          ),
        ),
        Effect.catch((error) =>
          Effect.logWarning("direct push live activity registration failed", {
            deviceId: input.deviceId,
            error: error.message,
          }).pipe(Effect.as(undefined)),
        ),
      );
    }
    return configured === null
      ? ({ delivery: "missing-credentials" } as const)
      : ({
          delivery: "ready",
          ...(input.enabled && deviceToken !== undefined
            ? {
                gatewayConfig: {
                  liveActivityDevicesUrl: configured.liveActivityDevicesUrl,
                  bearerToken: deviceToken,
                },
              }
            : {}),
        } as const);
  });

  const isActive: DirectPush["Service"]["isActive"] = Effect.gen(function* () {
    const [registered, liveActivities] = yield* Effect.all([
      loadDevices.pipe(Effect.orElseSucceed(() => [])),
      loadLiveActivityDevices.pipe(Effect.orElseSucceed(() => [])),
    ]);
    if (registered.length === 0 && liveActivities.length === 0) return false;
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
    const alert = directPushAlertFor({ ...alertInput, botName, replyText });
    if (alert === null) return null;
    // Pin the lock-screen action category and a stable collapse id the phone can dismiss by.
    const phase = alertInput.state?.phase;
    const requestId = shell?.pendingRuntimeRequest?.id ?? null;
    if (phase === "waiting_for_approval") {
      return {
        ...alert,
        category: "T3_APPROVAL" as const,
        collapseId: requestId !== null ? approvalCollapseId(requestId) : threadCollapseId(threadId),
        ...(requestId !== null ? { requestId } : {}),
      };
    }
    return {
      ...alert,
      category: "T3_THREAD_REPLY" as const,
      collapseId:
        phase === "waiting_for_input" && requestId !== null
          ? approvalCollapseId(requestId)
          : threadCollapseId(threadId),
      ...(phase === "waiting_for_input" && requestId !== null ? { requestId } : {}),
    };
  });

  /**
   * Silent `content-available` send asking phones to drop the outstanding alert: the request was
   * answered, the thread was read or replied to on another surface, or a new alert replaces it.
   * Best effort by design — the phone's own dismiss also clears it.
   */
  const retireReadMobileNotifications = Effect.fnUntraced(function* (
    threadId: ThreadId,
    outstanding: OutstandingAlert,
  ) {
    const target = yield* loadGateway(false);
    if (target === null) return;
    const registered = yield* loadDevices.pipe(Effect.orElseSucceed(() => []));
    if (registered.length === 0) return;
    const retireAlert: PushGatewayAlert = {
      title: "",
      body: "",
      environmentId: outstanding.environmentId,
      threadId,
      deepLink: outstanding.deepLink,
      collapseId: outstanding.collapseId,
      retire: true,
    };
    yield* Effect.forEach(
      registered,
      (device) =>
        deliver(target, device, retireAlert).pipe(
          Effect.catch((error) =>
            Effect.logWarning("direct push retire failed", {
              deviceId: device.deviceId,
              collapseId: outstanding.collapseId,
              error: error.message,
            }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
    yield* Effect.logInfo("direct push alert retired", {
      threadId,
      collapseId: outstanding.collapseId,
      deviceCount: registered.length,
    });
  });

  /** Retires the still-shown alert once its request closed or the thread moved past it elsewhere. */
  const retireStaleOutstanding = Effect.fnUntraced(function* (
    threadId: ThreadId,
    outstanding: OutstandingAlert,
    replaceWithCollapseId?: string,
  ) {
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const epochMs = (value: Schema.Schema.Type<typeof Schema.DateTimeUtc> | null | undefined) =>
      value == null ? null : DateTime.toEpochMillis(value);
    const visitedAfterSent =
      (epochMs(shell?.lastVisitedAt) ?? 0) > outstanding.sentAtMs ||
      (epochMs(shell?.latestUserAuthoredMessageAt) ?? 0) > outstanding.sentAtMs;
    const requestGone =
      outstanding.requestId !== null &&
      (shell?.pendingRuntimeRequest?.id ?? null) !== outstanding.requestId;
    const replaced =
      replaceWithCollapseId !== undefined && replaceWithCollapseId !== outstanding.collapseId;
    if (!visitedAfterSent && !requestGone && !replaced) return false;
    outstandingAlertByThread.delete(threadId);
    yield* retireReadMobileNotifications(threadId, outstanding);
    return true;
  });

  const reportLiveActivityState = Effect.fnUntraced(function* (
    target: PushGateway,
    threadId: ThreadId,
    state: RelayAgentActivityState | null,
  ) {
    const signature = liveActivityStateSignature(state);
    if (lastLiveActivitySigByThread.get(threadId) === signature) return;
    if (state !== null) {
      environmentIdByThread.set(threadId, state.environmentId);
      if (state.phase === "completed" || state.phase === "failed") {
        activeLiveActivityThreads.delete(threadId);
      } else {
        activeLiveActivityThreads.set(threadId, state);
      }
      lastLiveActivitySigByThread.set(threadId, signature);
      yield* postGatewayJson(target.liveActivityStateUrl, target.token, {
        environmentId: state.environmentId,
        threadId,
        state: toGatewayThreadState(state),
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("direct push live activity state report failed", {
            threadId,
            error: error.message,
          }),
        ),
      );
      return;
    }
    activeLiveActivityThreads.delete(threadId);
    const environmentId = environmentIdByThread.get(threadId);
    if (environmentId === undefined) return;
    environmentIdByThread.delete(threadId);
    lastLiveActivitySigByThread.set(threadId, signature);
    yield* postGatewayJson(target.liveActivityStateUrl, target.token, {
      environmentId,
      threadId,
      state: null,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("direct push live activity state clear failed", {
          threadId,
          error: error.message,
        }),
      ),
    );
  });

  const heartbeat: DirectPush["Service"]["heartbeat"] = Effect.gen(function* () {
    if (activeLiveActivityThreads.size === 0) return;
    const target = yield* loadGateway(false);
    const liveActivities = yield* loadLiveActivityDevices.pipe(Effect.orElseSucceed(() => []));
    if (target === null || liveActivities.length === 0) return;
    yield* Effect.forEach(
      [...activeLiveActivityThreads.entries()],
      ([threadId, state]) =>
        postGatewayJson(target.liveActivityStateUrl, target.token, {
          environmentId: state.environmentId,
          threadId,
          state: toGatewayThreadState(state),
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("direct push live activity heartbeat failed", {
              threadId,
              error: error.message,
            }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  }).pipe(Effect.withSpan("DirectPush.heartbeat"));

  const publish: DirectPush["Service"]["publish"] = Effect.fn("DirectPush.publish")(
    function* (threadId, state) {
      const target = yield* loadGateway(false);
      const liveActivities = yield* loadLiveActivityDevices.pipe(Effect.orElseSucceed(() => []));
      if (target !== null && liveActivities.length > 0) {
        yield* reportLiveActivityState(target, threadId, state);
      }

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
      const staleOutstanding = outstandingAlertByThread.get(threadId);
      if (directPushAlertFor(alertInput) === null) {
        if (staleOutstanding !== undefined) {
          yield* retireStaleOutstanding(threadId, staleOutstanding);
        }
        return;
      }
      const registered = yield* loadDevices.pipe(Effect.orElseSucceed(() => []));
      if (target === null || registered.length === 0) return;
      const alert = yield* enrichAlert(threadId, alertInput);
      if (alert === null) return;
      if (staleOutstanding !== undefined) {
        yield* retireStaleOutstanding(threadId, staleOutstanding, alert.collapseId);
      }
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
      if (alert.collapseId !== undefined) {
        outstandingAlertByThread.set(threadId, {
          collapseId: alert.collapseId,
          requestId: alert.requestId ?? null,
          environmentId: alert.environmentId,
          deepLink: alert.deepLink,
          sentAtMs: alertInput.nowMs,
        });
      }
    },
  );

  return DirectPush.of({
    registerDevice,
    unregisterDevice,
    registerLiveActivity,
    isActive,
    publish,
    heartbeat,
  });
});

export const layer = Layer.effect(DirectPush, make);
