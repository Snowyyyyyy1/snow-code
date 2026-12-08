import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  DirectPushApsEnvironment,
  DirectPushDeviceToken,
  DirectPushNotificationCategory,
} from "./directPush.ts";

/**
 * Wire contract between a Snow Code host and the push gateway (`infra/push-gateway`).
 *
 * The gateway alone holds the owner's APNs Auth Key. A host keeps the phones that registered with
 * it and posts one alert per phone; the gateway signs the APNs request and reports what APNs said.
 * Hosts authenticate with `Authorization: Bearer <host token>`.
 */
export const PUSH_GATEWAY_ALERTS_PATH = "/v1/alerts";
export const PUSH_GATEWAY_LIVE_ACTIVITY_DEVICES_PATH = "/v1/live-activities/devices";
export const PUSH_GATEWAY_LIVE_ACTIVITY_STATE_PATH = "/v1/live-activities/state";
export const PUSH_GATEWAY_HEALTH_PATH = "/healthz";

export const PushGatewayLiveActivityPhase = Schema.Literals([
  "starting",
  "running",
  "waiting_for_approval",
  "waiting_for_input",
  "completed",
  "failed",
  "stale",
]);
export type PushGatewayLiveActivityPhase = typeof PushGatewayLiveActivityPhase.Type;

export const PushGatewayLiveActivityDeviceRequest = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  bundleId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  apsEnvironment: DirectPushApsEnvironment,
  enabled: Schema.Boolean,
  pushToStartToken: Schema.optional(Schema.NullOr(DirectPushDeviceToken)),
  activityId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(128)))),
  updateToken: Schema.optional(Schema.NullOr(DirectPushDeviceToken)),
});
export type PushGatewayLiveActivityDeviceRequest = typeof PushGatewayLiveActivityDeviceRequest.Type;

export const PushGatewayLiveActivityDeviceResult = Schema.Struct({
  ok: Schema.Boolean,
  deviceToken: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_024))),
});
export type PushGatewayLiveActivityDeviceResult = typeof PushGatewayLiveActivityDeviceResult.Type;

export const PushGatewayLiveActivityThreadState = Schema.Struct({
  environmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  threadId: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  botId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  projectTitle: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  threadTitle: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  modelTitle: Schema.String.check(Schema.isMaxLength(200)),
  phase: PushGatewayLiveActivityPhase,
  headline: Schema.String.check(Schema.isMaxLength(200)),
  updatedAt: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  deepLink: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
});
export type PushGatewayLiveActivityThreadState = typeof PushGatewayLiveActivityThreadState.Type;

export const PushGatewayLiveActivityStateRequest = Schema.Struct({
  environmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  threadId: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  state: Schema.NullOr(PushGatewayLiveActivityThreadState),
});
export type PushGatewayLiveActivityStateRequest = typeof PushGatewayLiveActivityStateRequest.Type;

export const PushGatewayLiveActivityStateResult = Schema.Struct({
  activeCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  delivered: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type PushGatewayLiveActivityStateResult = typeof PushGatewayLiveActivityStateResult.Type;

export const PushGatewayAlert = Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(1_000)),
  body: Schema.String.check(Schema.isMaxLength(4_000)),
  environmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  threadId: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  deepLink: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
  /**
   * iOS notification category (`aps.category`) for lock-screen actions. Absent on servers that
   * predate quick actions; the phone then only offers the default tap.
   */
  category: Schema.optional(DirectPushNotificationCategory),
  /**
   * Stable APNs `apns-collapse-id`: `req:<runtimeRequestId>` for a pending request, else
   * `thread:<threadId>`. The phone dismisses the delivered notification by this id.
   */
  collapseId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(700))),
  /** The pending runtime request an approval alert answers. */
  requestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  /**
   * Silent (`content-available: 1`) send asking the phone to dismiss `collapseId`: the request was
   * answered or the thread was read on another surface. Title and body stay empty.
   */
  retire: Schema.optional(Schema.Boolean),
});
export type PushGatewayAlert = typeof PushGatewayAlert.Type;

export const PushGatewayAlertRequest = Schema.Struct({
  deviceToken: DirectPushDeviceToken,
  bundleId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  /** The environment the phone reported. The gateway tries the other one on BadDeviceToken. */
  apsEnvironment: DirectPushApsEnvironment,
  alert: PushGatewayAlert,
});
export type PushGatewayAlertRequest = typeof PushGatewayAlertRequest.Type;

/**
 * - `delivered`: APNs accepted it; `apsEnvironment` is the environment that worked.
 * - `unregister`: the token is dead for this app in both environments; the host forgets the phone.
 * - `failed`: try again with the next alert; `reason` carries the APNs reason when there is one.
 */
export const PushGatewayAlertResult = Schema.Struct({
  outcome: Schema.Literals(["delivered", "unregister", "failed"]),
  apsEnvironment: DirectPushApsEnvironment,
  reason: Schema.NullOr(Schema.String),
});
export type PushGatewayAlertResult = typeof PushGatewayAlertResult.Type;
