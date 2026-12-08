import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Direct push: a phone with no T3 account registers its APNs token with each paired host, and
 * each host sends alerts for its own threads straight to APNs with the owner's Auth Key.
 */
export const DirectPushApsEnvironment = Schema.Literals(["sandbox", "production"]);
export type DirectPushApsEnvironment = typeof DirectPushApsEnvironment.Type;

/**
 * The notification category a host pins on an alert. `T3_APPROVAL` carries a pending runtime
 * request the phone can answer with Allow/Deny actions; `T3_THREAD_REPLY` carries a thread the
 * phone can answer with a quick-reply text action.
 */
export const DirectPushNotificationCategory = Schema.Literals(["T3_APPROVAL", "T3_THREAD_REPLY"]);
export type DirectPushNotificationCategory = typeof DirectPushNotificationCategory.Type;

/** An APNs device or Live Activity token is 32+ bytes, sent as hex (Live Activity tokens can exceed 100 bytes). */
export const DirectPushDeviceToken = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{64,512}$/));

export const DirectPushRegisterDeviceInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  label: Schema.String.check(Schema.isMaxLength(200)),
  platform: Schema.Literal("ios"),
  pushToken: DirectPushDeviceToken,
  bundleId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  apsEnvironment: DirectPushApsEnvironment,
});
export type DirectPushRegisterDeviceInput = typeof DirectPushRegisterDeviceInput.Type;

export const DirectPushRegisterLiveActivityInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  bundleId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  apsEnvironment: DirectPushApsEnvironment,
  enabled: Schema.Boolean,
  pushToStartToken: Schema.optional(Schema.NullOr(DirectPushDeviceToken)),
  activityId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(128)))),
  updateToken: Schema.optional(Schema.NullOr(DirectPushDeviceToken)),
});
export type DirectPushRegisterLiveActivityInput = typeof DirectPushRegisterLiveActivityInput.Type;

export const DirectPushLiveActivityGatewayConfig = Schema.Struct({
  liveActivityDevicesUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
  bearerToken: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)),
});
export type DirectPushLiveActivityGatewayConfig = typeof DirectPushLiveActivityGatewayConfig.Type;

/** `missing-credentials`: the host keeps the device but has no APNs Auth Key to send with. */
export const DirectPushRegisterDeviceResult = Schema.Struct({
  delivery: Schema.Literals(["ready", "missing-credentials"]),
  gatewayConfig: Schema.optional(DirectPushLiveActivityGatewayConfig),
});
export type DirectPushRegisterDeviceResult = typeof DirectPushRegisterDeviceResult.Type;

export const DirectPushUnregisterDeviceInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type DirectPushUnregisterDeviceInput = typeof DirectPushUnregisterDeviceInput.Type;

export class DirectPushError extends Schema.TaggedError<DirectPushError>()("DirectPushError", {
  reason: Schema.Literals(["persistence"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return "The host could not save the push device registration.";
  }
}
