// oxlint-disable effecttsgo/global-fetch -- Browser and WebView stream transports run without an Effect runtime.
import { fromBase64Url, toBase64Url } from "@t3tools/shared/e2ee/protocol";

import { createE2eeFetch } from "../e2ee/e2eeFetch.ts";
import type { E2eeClientKey } from "../e2ee/e2eeKeyStore.ts";
import { type BrowserWebSocket, E2eeWebSocket } from "../e2ee/e2eeWebSocket.ts";

/**
 * The connection's E2EE key, in base64url so the access survives JSON into a WebView document.
 * Present when the environment is reached over an end-to-end encrypted relay route, which refuses
 * plaintext requests and WebSocket upgrades.
 */
export interface DeviceHubE2ee {
  readonly environmentId: string;
  readonly deviceKeyId: string;
  readonly deviceKey: string;
}

export interface DeviceHubAccess {
  readonly httpBase: string;
  readonly wsBase: string;
  readonly query: Readonly<Record<string, string>>;
  readonly credentials: boolean;
  readonly e2ee?: DeviceHubE2ee;
}

export const withDeviceHubQuery = (url: string, access: DeviceHubAccess): string => {
  const entries = Object.entries(access.query);
  if (entries.length === 0) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}${new URLSearchParams(entries).toString()}`;
};

export const deviceHubE2ee = (key: E2eeClientKey): DeviceHubE2ee => ({
  environmentId: key.environmentId,
  deviceKeyId: key.deviceKeyIdB64u,
  deviceKey: toBase64Url(key.deviceKey),
});

const clientKey = (e2ee: DeviceHubE2ee): E2eeClientKey => ({
  environmentId: e2ee.environmentId,
  deviceKeyIdB64u: e2ee.deviceKeyId,
  deviceKeyId: fromBase64Url(e2ee.deviceKeyId),
  deviceKey: fromBase64Url(e2ee.deviceKey),
});

/** Opens a WebSocket to a hub URL, inside the encrypted socket gateway when the route needs it. */
export const openDeviceHubSocket = (access: DeviceHubAccess, url: string): BrowserWebSocket =>
  access.e2ee === undefined ? new WebSocket(url) : new E2eeWebSocket(url, clientKey(access.e2ee));

/** `fetch` for hub URLs, through the encrypted HTTP tunnel when the route needs it. */
export const deviceHubFetch = (access: Pick<DeviceHubAccess, "e2ee">): typeof globalThis.fetch => {
  const e2ee = access.e2ee;
  if (e2ee === undefined) return (input, init) => globalThis.fetch(input, init);
  const key = clientKey(e2ee);
  return createE2eeFetch((input, init) => globalThis.fetch(input, init), { resolveKey: () => key });
};
