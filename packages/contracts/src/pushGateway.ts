import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { DirectPushApsEnvironment, DirectPushDeviceToken } from "./directPush.ts";

/**
 * Wire contract between a Snow Code host and the push gateway (`infra/push-gateway`).
 *
 * The gateway alone holds the owner's APNs Auth Key. A host keeps the phones that registered with
 * it and posts one alert per phone; the gateway signs the APNs request and reports what APNs said.
 * Hosts authenticate with `Authorization: Bearer <host token>`.
 */
export const PUSH_GATEWAY_ALERTS_PATH = "/v1/alerts";
export const PUSH_GATEWAY_HEALTH_PATH = "/healthz";

export const PushGatewayAlert = Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(1_000)),
  body: Schema.String.check(Schema.isMaxLength(4_000)),
  environmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  threadId: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  deepLink: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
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
