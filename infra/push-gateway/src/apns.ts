// oxlint-disable effecttsgo/node-builtin-import -- APNs provider tokens need ES256 with raw (P1363) signatures.
import * as NodeCrypto from "node:crypto";

import type {
  DirectPushApsEnvironment,
  PushGatewayAlert,
  PushGatewayLiveActivityPhase,
} from "@t3tools/contracts";

/** The owner's APNs Auth Key (.p8) and the ids Apple issued with it. */
export interface ApnsAuthKey {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKeyPem: string;
}

// APNs rejects a provider token older than one hour and throttles refreshes more often than
// every 20 minutes, so a token is reused for 50 minutes.
export const APNS_PROVIDER_TOKEN_TTL_SECONDS = 50 * 60;

export function signApnsProviderToken(key: ApnsAuthKey, issuedAtSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: key.keyId })).toString(
    "base64url",
  );
  const claims = Buffer.from(JSON.stringify({ iss: key.teamId, iat: issuedAtSeconds })).toString(
    "base64url",
  );
  const signingInput = `${header}.${claims}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput), {
    key: key.privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${signature.toString("base64url")}`;
}

/** Signs once per key and TTL window; a new key or an expired window signs again. */
export function makeApnsProviderTokenCache() {
  let cached: {
    readonly cacheKey: string;
    readonly token: string;
    readonly issuedAt: number;
  } | null = null;
  return {
    get(key: ApnsAuthKey, nowSeconds: number): string {
      const cacheKey = `${key.teamId}:${key.keyId}:${key.privateKeyPem}`;
      if (
        cached !== null &&
        cached.cacheKey === cacheKey &&
        nowSeconds - cached.issuedAt < APNS_PROVIDER_TOKEN_TTL_SECONDS
      ) {
        return cached.token;
      }
      const token = signApnsProviderToken(key, nowSeconds);
      cached = { cacheKey, token, issuedAt: nowSeconds };
      return token;
    },
    /** APNs said the token expired or is invalid; the next send signs a fresh one. */
    invalidate(): void {
      cached = null;
    },
  };
}

export function apnsOrigin(environment: DirectPushApsEnvironment): string {
  return environment === "production"
    ? "https://api.push.apple.com"
    : "https://api.sandbox.push.apple.com";
}

export type ApnsAlert = PushGatewayAlert;

export interface ApnsRequest {
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type ApnsAlertRequest = ApnsRequest;

export interface LiveActivityAggregateRow {
  readonly environmentId: string;
  readonly threadId: string;
  readonly botId?: string;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly modelTitle: string;
  readonly phase: PushGatewayLiveActivityPhase;
  readonly status: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

export interface LiveActivityAggregateState {
  readonly title: string;
  readonly subtitle: string;
  readonly activeCount: number;
  readonly updatedAt: string;
  readonly activities: ReadonlyArray<LiveActivityAggregateRow>;
}

export type ApnsLiveActivityEvent = "start" | "update" | "end";

const LIVE_ACTIVITY_NAME = "AgentActivity";
const LIVE_ACTIVITY_ATTRIBUTES_TYPE = "LiveActivityAttributes";
const LIVE_ACTIVITY_STALE_AFTER_SECONDS = 10 * 60;
const LIVE_ACTIVITY_DISMISS_AFTER_SECONDS = 5 * 60;
const LIVE_ACTIVITY_CONTENTLESS_DISMISS_AFTER_SECONDS = 15;
const MAX_LIVE_ACTIVITY_PAYLOAD_BYTES = 4_096;
const MAX_SUMMARY_TEXT_LENGTH = 120;
const MIN_FITTED_TEXT_LENGTH = 8;

// APNs caps an alert payload at 4 KB; titles and bodies are cut well below it.
const MAX_TITLE_LENGTH = 120;
const MAX_BODY_LENGTH = 600;

function truncate(text: string, maxLength: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed
    .slice(0, maxLength - 1)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd()}…`;
}

function contentState(state: LiveActivityAggregateState) {
  return {
    name: LIVE_ACTIVITY_NAME,
    props: JSON.stringify(state),
  };
}

function liveActivityStartAlert(state: LiveActivityAggregateState | null, maxTextLength: number) {
  const first = state?.activities[0];
  const title = truncate(state?.title || "Snow Code", maxTextLength);
  const rawBody = first
    ? `${first.threadTitle} · ${first.projectTitle}`
    : state?.subtitle || "Agent work in progress";
  return {
    title,
    body: truncate(rawBody, maxTextLength),
  };
}

function buildLiveActivityPayload(input: {
  readonly event: ApnsLiveActivityEvent;
  readonly nowEpochSeconds: number;
  readonly state: LiveActivityAggregateState | null;
  readonly maxAlertTextLength?: number;
}) {
  const timestamp = input.nowEpochSeconds;
  if (input.event === "end") {
    return {
      aps: {
        timestamp,
        event: "end",
        ...(input.state ? { "content-state": contentState(input.state) } : {}),
        "dismissal-date":
          timestamp +
          (input.state
            ? LIVE_ACTIVITY_DISMISS_AFTER_SECONDS
            : LIVE_ACTIVITY_CONTENTLESS_DISMISS_AFTER_SECONDS),
      },
    };
  }
  if (input.event === "start") {
    // ActivityKit requires `aps.alert` on remote push-to-start; without it APNs returns 200 but iOS drops the start.
    return {
      aps: {
        timestamp,
        event: "start",
        "attributes-type": LIVE_ACTIVITY_ATTRIBUTES_TYPE,
        attributes: {},
        ...(input.state ? { "content-state": contentState(input.state) } : {}),
        alert: liveActivityStartAlert(
          input.state,
          input.maxAlertTextLength ?? MAX_SUMMARY_TEXT_LENGTH,
        ),
        "stale-date": timestamp + LIVE_ACTIVITY_STALE_AFTER_SECONDS,
      },
    };
  }
  return {
    aps: {
      timestamp,
      event: "update",
      ...(input.state ? { "content-state": contentState(input.state) } : {}),
      "stale-date": timestamp + LIVE_ACTIVITY_STALE_AFTER_SECONDS,
    },
  };
}

function isUrgentLiveActivityState(state: LiveActivityAggregateState | null): boolean {
  if (state === null) return false;
  return state.activities.some(
    (row) =>
      row.phase === "waiting_for_approval" ||
      row.phase === "waiting_for_input" ||
      row.phase === "failed",
  );
}

/**
 * Builds an APNs `liveactivity` request matching `expo-widgets`'s Swift `LiveActivityAttributes`
 * (`content-state: { name: "AgentActivity", props: JSON }`). Shrinks titles/rows to stay under 4 KB.
 */
export function makeApnsLiveActivityRequest(input: {
  readonly token: string;
  readonly bundleId: string;
  readonly providerToken: string;
  readonly event: ApnsLiveActivityEvent;
  readonly nowEpochSeconds: number;
  readonly state: LiveActivityAggregateState | null;
}): ApnsRequest {
  let body = JSON.stringify(
    buildLiveActivityPayload({
      event: input.event,
      nowEpochSeconds: input.nowEpochSeconds,
      state: input.state,
    }),
  );
  if (input.state !== null) {
    const state = input.state;
    let rowCount = state.activities.length;
    let maxTextLength = MAX_SUMMARY_TEXT_LENGTH;
    while (
      Buffer.byteLength(body, "utf8") > MAX_LIVE_ACTIVITY_PAYLOAD_BYTES &&
      (rowCount > 0 || maxTextLength > MIN_FITTED_TEXT_LENGTH)
    ) {
      if (maxTextLength > MIN_FITTED_TEXT_LENGTH) {
        maxTextLength = Math.max(MIN_FITTED_TEXT_LENGTH, Math.floor(maxTextLength * 0.8));
      } else {
        rowCount -= 1;
        maxTextLength = MAX_SUMMARY_TEXT_LENGTH;
      }
      body = JSON.stringify(
        buildLiveActivityPayload({
          event: input.event,
          nowEpochSeconds: input.nowEpochSeconds,
          maxAlertTextLength: maxTextLength,
          state: {
            ...state,
            activities: state.activities.slice(0, rowCount).map((row) => ({
              ...row,
              projectTitle: truncate(row.projectTitle, maxTextLength),
              threadTitle: truncate(row.threadTitle, maxTextLength),
              modelTitle: truncate(row.modelTitle, maxTextLength),
            })),
          },
        }),
      );
    }
  }
  const priority = input.event !== "update" || isUrgentLiveActivityState(input.state) ? "10" : "5";
  return {
    path: `/3/device/${input.token}`,
    headers: {
      authorization: `bearer ${input.providerToken}`,
      "apns-push-type": "liveactivity",
      "apns-priority": priority,
      "apns-topic": `${input.bundleId}.push-type.liveactivity`,
      "content-type": "application/json",
    },
    body,
  };
}

/**
 * Matches the T3 relay's push payload, so the app's foreground suppression and tap routing read
 * `body.deepLink` the same way for both delivery paths.
 *
 * `retire: true` sends a silent `content-available` push instead of an alert; the phone dismisses
 * the delivered notification identified by the `apns-collapse-id` header.
 */
export function makeApnsAlertRequest(input: {
  readonly deviceToken: string;
  readonly bundleId: string;
  readonly providerToken: string;
  readonly alert: ApnsAlert;
}): ApnsAlertRequest {
  const alert = input.alert;
  const collapseId = alert.collapseId;
  const retire = alert.retire === true && collapseId !== undefined;
  const payload = retire
    ? {
        aps: { "content-available": 1 },
        body: {
          environmentId: alert.environmentId,
          threadId: alert.threadId,
          deepLink: alert.deepLink,
          retire: true,
          collapseId,
        },
      }
    : {
        aps: {
          alert: {
            title: truncate(alert.title, MAX_TITLE_LENGTH),
            body: truncate(alert.body, MAX_BODY_LENGTH),
          },
          sound: "default",
          "thread-id": `${alert.environmentId}/${alert.threadId}`,
          ...(alert.category === undefined ? {} : { category: alert.category }),
        },
        // Expo exposes userInfo.body as notification.content.data for remote pushes.
        body: {
          environmentId: alert.environmentId,
          threadId: alert.threadId,
          deepLink: alert.deepLink,
          ...(alert.category === undefined ? {} : { category: alert.category }),
          ...(collapseId === undefined ? {} : { collapseId }),
          ...(alert.requestId === undefined ? {} : { requestId: alert.requestId }),
        },
      };
  return {
    path: `/3/device/${input.deviceToken}`,
    headers: {
      authorization: `bearer ${input.providerToken}`,
      "apns-push-type": retire ? "background" : "alert",
      "apns-priority": retire ? "5" : "10",
      "apns-topic": input.bundleId,
      "content-type": "application/json",
      ...(collapseId === undefined ? {} : { "apns-collapse-id": collapseId }),
    },
    body: JSON.stringify(payload),
  };
}

export interface ApnsResponse {
  readonly status: number;
  readonly reason: string | null;
}

/**
 * - `unregister`: the token is dead for this app; forget the device.
 * - `wrong-environment`: a token from the other APNs environment also reads as BadDeviceToken,
 *   so the sender tries the other one before forgetting the device.
 * - `refresh-token`: the provider token expired or was refused; sign a new one and retry once.
 */
export type ApnsOutcome =
  | "delivered"
  | "unregister"
  | "wrong-environment"
  | "refresh-token"
  | "failed";

export function classifyApnsResponse(response: ApnsResponse): ApnsOutcome {
  if (response.status >= 200 && response.status < 300) return "delivered";
  if (response.status === 410) return "unregister";
  switch (response.reason) {
    case "BadDeviceToken":
      return "wrong-environment";
    case "DeviceTokenNotForTopic":
    case "Unregistered":
      return "unregister";
    case "ExpiredProviderToken":
    case "InvalidProviderToken":
      return "refresh-token";
    default:
      return "failed";
  }
}

export function otherApsEnvironment(
  environment: DirectPushApsEnvironment,
): DirectPushApsEnvironment {
  return environment === "production" ? "sandbox" : "production";
}

export function parseApnsReason(body: string): string | null {
  if (body.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" &&
      parsed !== null &&
      "reason" in parsed &&
      typeof parsed.reason === "string"
      ? parsed.reason
      : null;
  } catch {
    return null;
  }
}
