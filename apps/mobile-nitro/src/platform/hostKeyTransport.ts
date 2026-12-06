import type { HostKeyForwarder } from "app-t3platform";
import * as Schema from "effect/Schema";

import { t3Platform } from "./native.ts";

const forwarders = new Map<string, HostKeyForwarder>();
const unpinned = new Set<string>();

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

/** Pins `origin` natively and starts its loopback forwarder. */
export async function trustPinnedHost(origin: string, pin: string): Promise<void> {
  const normalized = new URL(origin).origin;
  const forwarder = await t3Platform().trustHostKey(normalized, pin);
  forwarders.set(normalized, forwarder);
  unpinned.delete(normalized);
  if (forwarder.mismatch) throw new HostKeyMismatchError({});
}

function pinnedRoute(address: string) {
  if (!/^(wss|https):/i.test(address)) return null;
  const socket = /^wss:/i.test(address);
  const url = URL.parse(address.replace(/^wss:/i, "https:"));
  if (url === null) return null;
  const origin = url.origin;
  let forwarder = forwarders.get(origin);
  if (forwarder === undefined) {
    if (unpinned.has(origin)) return null;
    if (!t3Platform().isHostKeyPinned(origin)) {
      unpinned.add(origin);
      return null;
    }
    // The pin outlived a JS reload but this table did not. Without a live listener, fail closed
    // rather than hand the request to the system's CA trust.
    forwarder = t3Platform().hostKeyForwarder(origin);
    if (forwarder !== undefined) forwarders.set(origin, forwarder);
  }
  return { url, origin, forwarder, socket };
}

/** A pinned `wss:` address, which only the native T3WebSocket may open: it checks the key itself. */
export function isPinnedSocket(address: string): boolean {
  return /^wss:/i.test(address) && pinnedRoute(address) !== null;
}

/** Whether `address` belongs to a pinned origin, which only a pinned transport may reach. */
export function isPinnedAddress(address: string): boolean {
  return pinnedRoute(address) !== null;
}

/**
 * `address` rewritten through its pinned origin's loopback forwarder, or `address` itself when
 * the origin is not pinned. Throws when a pinned origin has no live forwarder: fail closed.
 */
export function pinnedHostUrl(address: string): string {
  const route = pinnedRoute(address);
  if (route === null) return address;
  const { url, forwarder, socket } = route;
  if (forwarder === undefined) throw new HostKeyForwarderUnavailableError({});
  const base = socket
    ? forwarder.forwarderOrigin.replace(/^http:/, "ws:")
    : forwarder.forwarderOrigin;
  return `${base}/${forwarder.token}${url.pathname}${url.search}${url.hash}`;
}

/** `pinnedHostUrl`, or null when a pinned origin has no live forwarder: unreachable, never CA trust. */
export function pinnedHostUrlOrNull(address: string): string | null {
  try {
    return pinnedHostUrl(address);
  } catch {
    return null;
  }
}

/**
 * Whether `address` is a pinned host's loopback forwarder URL. It works only inside this app while
 * it runs, and its path carries the forwarder's launch token, so it never goes to another app.
 */
export function isPinnedForwarderUrl(address: string): boolean {
  for (const forwarder of forwarders.values()) {
    if (address.startsWith(`${forwarder.forwarderOrigin}/${forwarder.token}/`)) return true;
  }
  return false;
}

/** A device hub's or preview stream's bases, each through its pinned forwarder when needed. */
export function pinnedHubAccess<A extends { readonly httpBase: string; readonly wsBase: string }>(
  access: A,
): A {
  return {
    ...access,
    httpBase: pinnedHostUrl(access.httpBase),
    wsBase: pinnedHostUrl(access.wsBase),
  };
}

/** Sends requests to a pinned origin through its loopback forwarder; others go to `fetchFn`. */
export function pinnedHostFetch(fetchFn: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const address =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const forwarded = pinnedHostUrl(address);
    if (forwarded === address) return fetchFn(input, init);
    const origin = new URL(address).origin;
    const assertHostKey = () => {
      if (t3Platform().hostKeyMismatch(origin)) throw new HostKeyMismatchError({});
    };
    assertHostKey();
    try {
      return await fetchFn(
        input instanceof Request ? new Request(forwarded, input) : forwarded,
        init,
      );
    } finally {
      assertHostKey();
    }
  };
}
