import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import * as Schema from "effect/Schema";

import { hostKeyModule, type HostKeyForwarder } from "./hostKeyModule";

const forwarders = new Map<string, HostKeyForwarder>();
const pinnedPins = new Map<string, string>();
const unpinned = new Set<string>();
let forwarderListenerAttached = false;

function attachForwarderListener(): void {
  if (forwarderListenerAttached || hostKeyModule?.addListener === undefined) return;
  forwarderListenerAttached = true;
  hostKeyModule.addListener("forwarderChanged", ({ origin, forwarderOrigin, token }) => {
    forwarders.set(origin, { forwarderOrigin, token });
    unpinned.delete(origin);
  });
}

export class HostKeyUnsupportedError extends Schema.TaggedError<
  HostKeyUnsupportedError,
  { readonly brand: unique symbol }
>()("HostKeyUnsupportedError", {}) {
  override get message(): string {
    return "This app build cannot verify host keys.";
  }
}

export class HostKeyMismatchError extends Schema.TaggedError<
  HostKeyMismatchError,
  { readonly brand: unique symbol }
>()("HostKeyMismatchError", {}) {
  override get message(): string {
    return "The host key changed. Pair this environment again with a new link.";
  }
}

export class HostKeyForwarderUnavailableError extends Schema.TaggedError<
  HostKeyForwarderUnavailableError,
  { readonly brand: unique symbol }
>()("HostKeyForwarderUnavailableError", {}) {
  override get message(): string {
    return "The pinned connection to this environment is not ready yet. Reopen the environment; restart the app if it does not recover.";
  }
}

export async function trustPinnedHost(origin: string, pin: string): Promise<void> {
  if (hostKeyModule === null) throw new HostKeyUnsupportedError({});
  attachForwarderListener();
  const normalized = new URL(origin).origin;
  const forwarder = await hostKeyModule.trust(normalized, pin);
  forwarders.set(normalized, forwarder);
  pinnedPins.set(normalized, pin);
  unpinned.delete(normalized);
  if (forwarder.mismatch) throw new HostKeyMismatchError({});
}

async function refreshPinnedForwarder(origin: string): Promise<HostKeyForwarder | null> {
  if (hostKeyModule === null) return null;
  if (hostKeyModule.ensureForwarder !== undefined) {
    const refreshed = await hostKeyModule.ensureForwarder(origin).catch(() => null);
    if (refreshed !== null) {
      forwarders.set(origin, refreshed);
      unpinned.delete(origin);
    }
    return refreshed;
  }
  const pin = pinnedPins.get(origin);
  if (pin !== undefined) {
    const refreshed = await hostKeyModule.trust(origin, pin).catch(() => null);
    if (refreshed !== null) {
      forwarders.set(origin, refreshed);
      unpinned.delete(origin);
      if (refreshed.mismatch) throw new HostKeyMismatchError({});
    }
    return refreshed;
  }
  const recovered = hostKeyModule.forwarder?.(origin) ?? null;
  if (recovered !== null) {
    forwarders.set(origin, recovered);
    unpinned.delete(origin);
  }
  return recovered;
}

function pinnedRoute(address: string) {
  if (!/^(wss|https):/i.test(address)) return null;
  attachForwarderListener();
  const socket = /^wss:/i.test(address);
  let url: URL;
  try {
    url = new URL(address.replace(/^wss:/i, "https:"));
  } catch {
    return null;
  }
  const origin = url.origin;
  let forwarder = forwarders.get(origin);
  if (forwarder === undefined) {
    if (unpinned.has(origin)) return null;
    if (hostKeyModule?.isPinned?.(origin) !== true) {
      if (hostKeyModule?.isPinned !== undefined) unpinned.add(origin);
      return null;
    }
    // The pin survived a JS reload but the forwarder table did not. Recover it from the
    // native registry; when no live listener answers, fail closed rather than passing the
    // request to system CA trust.
    const recovered = hostKeyModule.forwarder?.(origin) ?? null;
    if (recovered === null) return { url, origin, forwarder: null, socket };
    forwarder = recovered;
    forwarders.set(origin, forwarder);
  }
  return { url, origin, forwarder, socket };
}

function formatForwardedUrl(url: URL, forwarder: HostKeyForwarder, socket: boolean): string {
  const base = socket
    ? forwarder.forwarderOrigin.replace(/^http:/, "ws:")
    : forwarder.forwarderOrigin;
  return `${base}/${forwarder.token}${url.pathname}${url.search}${url.hash}`;
}

export function isPinnedSocket(address: string): boolean {
  return pinnedRoute(address)?.socket === true;
}

export function pinnedHostUrl(address: string): string {
  const route = pinnedRoute(address);
  if (route === null) return address;
  const { url, forwarder, socket } = route;
  if (forwarder === null) throw new HostKeyForwarderUnavailableError({});
  return formatForwardedUrl(url, forwarder, socket);
}

export function resolveMobileAssetUrl(httpBaseUrl: string, relativeUrl: string): string | null {
  const url = resolveAssetUrl(httpBaseUrl, relativeUrl);
  return url === null ? null : pinnedHostUrl(url);
}

function assertPinnedHostKey(address: string): void {
  const route = pinnedRoute(address);
  if (route !== null && hostKeyModule?.hasMismatch(route.origin))
    throw new HostKeyMismatchError({});
}

function canReplayFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): boolean {
  if (init?.signal?.aborted) return false;
  if (!(input instanceof Request)) return true;
  if (input.signal.aborted) return false;
  return input.method === "GET" || input.method === "HEAD";
}

export const fetchPinnedHost: typeof fetch = async (input, init) => {
  const address = input instanceof Request ? input.url : String(input);
  const route = pinnedRoute(address);
  if (route === null) return fetch(input, init);
  let activeForwarder = route.forwarder;
  if (activeForwarder === null) {
    activeForwarder = await refreshPinnedForwarder(route.origin);
    if (activeForwarder === null) throw new HostKeyForwarderUnavailableError({});
  }
  const url = formatForwardedUrl(route.url, activeForwarder, route.socket);
  assertPinnedHostKey(address);
  const request = input instanceof Request ? new Request(url, input) : url;
  try {
    return await fetch(request, init);
  } catch (error) {
    assertPinnedHostKey(address);
    const refreshed = await refreshPinnedForwarder(route.origin);
    if (refreshed !== null && canReplayFetch(input, init)) {
      const retryUrl = formatForwardedUrl(route.url, refreshed, route.socket);
      const retryRequest = input instanceof Request ? new Request(retryUrl, input) : retryUrl;
      return await fetch(retryRequest, init);
    }
    throw error;
  } finally {
    assertPinnedHostKey(address);
  }
};
