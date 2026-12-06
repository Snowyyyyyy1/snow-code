import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Direct push: a phone with no T3 account registers its APNs token with each paired host, and
 * each host sends alerts for its own threads straight to APNs with the owner's Auth Key.
 */
export const DirectPushApsEnvironment = Schema.Literals(["sandbox", "production"]);
export type DirectPushApsEnvironment = typeof DirectPushApsEnvironment.Type;

/** An APNs device token is 32 or more bytes, sent as hex. */
export const DirectPushDeviceToken = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{64,200}$/));

export const DirectPushRegisterDeviceInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  label: Schema.String.check(Schema.isMaxLength(200)),
  platform: Schema.Literal("ios"),
  pushToken: DirectPushDeviceToken,
  bundleId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  apsEnvironment: DirectPushApsEnvironment,
});
export type DirectPushRegisterDeviceInput = typeof DirectPushRegisterDeviceInput.Type;

/** `missing-credentials`: the host keeps the device but has no APNs Auth Key to send with. */
export const DirectPushRegisterDeviceResult = Schema.Struct({
  delivery: Schema.Literals(["ready", "missing-credentials"]),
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
