// oxlint-disable effecttsgo/node-builtin-import -- plain Node HMAC token helper for the push gateway.
import * as NodeCrypto from "node:crypto";

import type { GatewayHost } from "./config.ts";

export const LIVE_ACTIVITY_DEVICE_TOKEN_PREFIX = "lad1.";
export const LIVE_ACTIVITY_DEVICE_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

const DEVICE_TOKEN_HMAC_DOMAIN = "snow-push-gateway:lad1";
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;
const HMAC_SHA256_BYTES = 32;

export interface LiveActivityDeviceTokenClaims {
  readonly group: string;
  readonly deviceId: string;
  readonly bundleId: string;
  readonly exp: number;
}

export type VerifyLiveActivityDeviceTokenResult =
  | {
      readonly ok: true;
      readonly host: GatewayHost;
      readonly claims: LiveActivityDeviceTokenClaims;
    }
  | { readonly ok: false; readonly reason: "invalid" | "expired" };

function deriveSigningKey(hostTokenSha256: Buffer): Buffer {
  return NodeCrypto.createHmac("sha256", hostTokenSha256).update(DEVICE_TOKEN_HMAC_DOMAIN).digest();
}

function signInput(hostTokenSha256: Buffer, signingInput: string): Buffer {
  return NodeCrypto.createHmac("sha256", deriveSigningKey(hostTokenSha256))
    .update(signingInput)
    .digest();
}

export function issueLiveActivityDeviceToken(
  host: GatewayHost,
  input: {
    readonly deviceId: string;
    readonly bundleId: string;
    readonly nowSeconds: number;
    readonly ttlSeconds?: number;
  },
): string {
  const claims: LiveActivityDeviceTokenClaims = {
    group: host.group,
    deviceId: input.deviceId,
    bundleId: input.bundleId,
    exp: input.nowSeconds + (input.ttlSeconds ?? LIVE_ACTIVITY_DEVICE_TOKEN_TTL_SECONDS),
  };
  const encodedPayload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signingInput = `${LIVE_ACTIVITY_DEVICE_TOKEN_PREFIX}${encodedPayload}`;
  const signature = signInput(host.tokenSha256, signingInput).toString("base64url");
  return `${signingInput}.${signature}`;
}

export function verifyLiveActivityDeviceToken(
  hosts: ReadonlyArray<GatewayHost>,
  token: string,
  nowSeconds: number,
): VerifyLiveActivityDeviceTokenResult {
  if (!token.startsWith(LIVE_ACTIVITY_DEVICE_TOKEN_PREFIX)) {
    return { ok: false, reason: "invalid" };
  }
  const rest = token.slice(LIVE_ACTIVITY_DEVICE_TOKEN_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || rest.indexOf(".", dot + 1) !== -1) {
    return { ok: false, reason: "invalid" };
  }
  const encodedPayload = rest.slice(0, dot);
  const encodedSig = rest.slice(dot + 1);
  if (!BASE64URL_SEGMENT.test(encodedPayload) || !BASE64URL_SEGMENT.test(encodedSig)) {
    return { ok: false, reason: "invalid" };
  }

  const providedSig = Buffer.from(encodedSig, "base64url");
  if (
    providedSig.byteLength !== HMAC_SHA256_BYTES ||
    providedSig.toString("base64url") !== encodedSig
  ) {
    return { ok: false, reason: "invalid" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>).group !== "string" ||
    typeof (parsed as Record<string, unknown>).deviceId !== "string" ||
    typeof (parsed as Record<string, unknown>).bundleId !== "string" ||
    typeof (parsed as Record<string, unknown>).exp !== "number" ||
    !Number.isFinite((parsed as Record<string, unknown>).exp)
  ) {
    return { ok: false, reason: "invalid" };
  }

  const claims: LiveActivityDeviceTokenClaims = {
    group: (parsed as Record<string, string>).group!,
    deviceId: (parsed as Record<string, string>).deviceId!,
    bundleId: (parsed as Record<string, string>).bundleId!,
    exp: (parsed as Record<string, number>).exp!,
  };

  const signingInput = `${LIVE_ACTIVITY_DEVICE_TOKEN_PREFIX}${encodedPayload}`;
  let matchedHost: GatewayHost | null = null;
  for (const host of hosts) {
    if (host.group !== claims.group) continue;
    const expectedSig = signInput(host.tokenSha256, signingInput);
    if (
      expectedSig.byteLength === providedSig.byteLength &&
      NodeCrypto.timingSafeEqual(expectedSig, providedSig)
    ) {
      matchedHost = host;
    }
  }
  if (matchedHost === null) {
    return { ok: false, reason: "invalid" };
  }
  if (claims.exp <= nowSeconds) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true, host: matchedHost, claims };
}
