/**
 * [INPUT]: T3HostKey's native pin registry and per-origin loopback listener.
 * [OUTPUT]: Installs pins and resolves the URLs used by mobile HTTP and media clients.
 * [POS]: Mobile transport boundary for clients whose native stack cannot check the host key.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import * as Schema from "effect/Schema";

import { hostKeyModule, type HostKeyForwarder } from "./hostKeyModule";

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

export async function trustPinnedHost(origin: string, pin: string): Promise<void> {
  if (hostKeyModule === null) throw new Error("This app build cannot verify host keys.");
  const normalized = new URL(origin).origin;
  const forwarder = await hostKeyModule.trust(normalized, pin);
  forwarders.set(normalized, forwarder);
  unpinned.delete(normalized);
  if (forwarder.mismatch) throw new HostKeyMismatchError({});
}

function pinnedRoute(address: string) {
  if (!/^(wss|https):/i.test(address)) return null;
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

export function isPinnedSocket(address: string): boolean {
  return pinnedRoute(address)?.socket === true;
}

export function pinnedHostUrl(address: string): string {
  const route = pinnedRoute(address);
  if (route === null) return address;
  const { url, forwarder, socket } = route;
  if (forwarder === null) throw new HostKeyForwarderUnavailableError({});
  const base = socket
    ? forwarder.forwarderOrigin.replace(/^http:/, "ws:")
    : forwarder.forwarderOrigin;
  return `${base}/${forwarder.token}${url.pathname}${url.search}${url.hash}`;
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

export const fetchPinnedHost: typeof fetch = async (input, init) => {
  const address = input instanceof Request ? input.url : String(input);
  const url = pinnedHostUrl(address);
  if (url === address) return fetch(input, init);
  assertPinnedHostKey(address);
  const request = input instanceof Request ? new Request(url, input) : url;
  try {
    return await fetch(request, init);
  } finally {
    assertPinnedHostKey(address);
  }
};
