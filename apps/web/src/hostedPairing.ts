import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";

import {
  getPairingTokenFromUrl,
  setE2eePairingSecretOnUrl,
  setPairingTokenOnUrl,
} from "@t3tools/shared/remote";
import { T3_CLOUD_ENABLED } from "@t3tools/shared/t3Cloud";

import { readPrimaryEnvironmentTarget } from "./environments/primary/target";

export interface HostedPairingRequest {
  readonly host: string;
  readonly token: string;
  readonly label: string;
}

export type HostedAppChannel = "latest" | "nightly";

/** The hosted web app, if this build has one. Snow Code has none unless VITE_HOSTED_APP_URL names it. */
export function configuredHostedAppUrl(): string | null {
  return (
    import.meta.env.VITE_HOSTED_APP_URL?.trim() ||
    (T3_CLOUD_ENABLED ? DEFAULT_HOSTED_APP_URL : null)
  );
}

/** Where copied thread and prompt links open: the hosted app, else this environment's own web UI. */
export function shareableAppUrl(): string {
  const hosted = configuredHostedAppUrl();
  if (hosted !== null) return hosted;
  // Windowless callers (unit tests) only read the link's path and query.
  if (typeof window === "undefined") return "http://localhost";
  const { origin, protocol } = window.location;
  if (protocol === "http:" || protocol === "https:") return origin;
  // The desktop renders from its own scheme; its local server serves the same web UI over HTTP.
  const target = readPrimaryEnvironmentTarget();
  return (target && originFromUrl(target.target.httpBaseUrl)) ?? origin;
}

function configuredBackendUrl(): string {
  return import.meta.env.VITE_HTTP_URL?.trim() || import.meta.env.VITE_WS_URL?.trim() || "";
}

function configuredHostedAppChannel(): HostedAppChannel | null {
  const channel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();
  return channel === "latest" || channel === "nightly" ? channel : null;
}

function originFromUrl(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export function isHostedStaticApp(url?: URL): boolean {
  if (configuredBackendUrl()) {
    return false;
  }

  if (configuredHostedAppChannel()) {
    return true;
  }

  if (url === undefined && (typeof window === "undefined" || window.location === undefined)) {
    return false;
  }

  const hostedAppUrl = configuredHostedAppUrl();
  const hostedOrigin = hostedAppUrl === null ? null : originFromUrl(hostedAppUrl);
  return hostedOrigin !== null && (url ?? new URL(window.location.href)).origin === hostedOrigin;
}

export function readHostedPairingRequest(url: URL = new URL(window.location.href)) {
  const host = url.searchParams.get("host")?.trim() ?? "";
  const token = getPairingTokenFromUrl(url)?.trim() ?? "";
  const label = url.searchParams.get("label")?.trim() ?? "";

  if (!host || !token) {
    return null;
  }

  return {
    host,
    token,
    label,
  } satisfies HostedPairingRequest;
}

export function hasHostedPairingRequest(url: URL = new URL(window.location.href)): boolean {
  return readHostedPairingRequest(url) !== null;
}

export function buildHostedPairingUrl(input: {
  readonly host: string;
  readonly token: string;
  readonly label?: string | null;
  readonly e2eePairingSecret?: string | null;
}): string | null {
  const hostedAppUrl = configuredHostedAppUrl();
  if (hostedAppUrl === null) return null;
  const url = new URL("/pair", hostedAppUrl);
  url.searchParams.set("host", input.host);

  const label = input.label?.trim();
  if (label) {
    url.searchParams.set("label", label);
  }

  const withToken = setPairingTokenOnUrl(url, input.token);
  return (
    input.e2eePairingSecret
      ? setE2eePairingSecretOnUrl(withToken, input.e2eePairingSecret)
      : withToken
  ).toString();
}

export function buildHostedChannelSelectionUrl(input: {
  readonly channel: HostedAppChannel;
}): string {
  const url = new URL("/__t3code/channel", configuredHostedAppUrl() ?? window.location.origin);
  url.searchParams.set("channel", input.channel);
  return url.toString();
}
