import { e2eeFetch, isE2eeOrigin } from "./e2eeFetch";

const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;

export interface CreateE2eeBlobCacheOptions {
  readonly fetchFn?: typeof globalThis.fetch;
  readonly isE2eeOrigin?: (url: string) => boolean;
  readonly createObjectURL?: (blob: Blob) => string;
  readonly revokeObjectURL?: (url: string) => void;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
}

export interface AcquiredE2eeBlobUrl {
  readonly url: string;
  readonly release: () => void;
}

interface CacheEntry {
  readonly key: string;
  readonly blobUrl: string;
  readonly size: number;
  refCount: number;
}

function splitFragment(url: string): readonly [baseUrl: string, fragment: string] {
  const hashIndex = url.indexOf("#");
  return hashIndex === -1 ? [url, ""] : [url.slice(0, hashIndex), url.slice(hashIndex)];
}

export function isE2eeAssetUrl(
  url: string,
  checkOrigin: (value: string) => boolean = isE2eeOrigin,
): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.pathname.startsWith("/api/assets/") && checkOrigin(parsed.origin);
  } catch {
    return false;
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createE2eeBlobCache(options?: CreateE2eeBlobCacheOptions) {
  const fetchFn = options?.fetchFn ?? e2eeFetch;
  const checkOrigin = options?.isE2eeOrigin ?? isE2eeOrigin;
  const createUrl = options?.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revokeUrl = options?.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url));
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;

  const entries = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<CacheEntry>>();
  let totalBytes = 0;

  const touch = (entry: CacheEntry) => {
    entries.delete(entry.key);
    entries.set(entry.key, entry);
  };

  const evictUnused = (keepKey?: string) => {
    if (entries.size <= maxEntries && totalBytes <= maxBytes) return;
    for (const [key, entry] of entries) {
      if (entries.size <= maxEntries && totalBytes <= maxBytes) break;
      if (key === keepKey || entry.refCount > 0) continue;
      entries.delete(key);
      totalBytes -= entry.size;
      revokeUrl(entry.blobUrl);
    }
  };

  const makeHandle = (entry: CacheEntry, fragment: string): AcquiredE2eeBlobUrl => {
    entry.refCount += 1;
    touch(entry);
    let released = false;
    return {
      url: entry.blobUrl + fragment,
      release: () => {
        if (released) return;
        released = true;
        entry.refCount = Math.max(0, entry.refCount - 1);
        evictUnused();
      },
    };
  };

  const acquire = async (
    url: string,
    acquireOptions?: { readonly cacheKey?: string; readonly signal?: AbortSignal },
  ): Promise<AcquiredE2eeBlobUrl> => {
    const [baseUrl, fragment] = splitFragment(url);
    if (!isE2eeAssetUrl(baseUrl, checkOrigin)) {
      return { url, release: () => {} };
    }

    const key = acquireOptions?.cacheKey ?? baseUrl;
    const existing = entries.get(key);
    if (existing !== undefined) {
      return makeHandle(existing, fragment);
    }

    let pending = inflight.get(key);
    if (pending === undefined) {
      pending = (async () => {
        const res = await fetchFn(baseUrl);
        if (!res.ok) {
          throw new Error(`E2EE asset fetch failed (${res.status}).`);
        }
        const buffer = await res.arrayBuffer();
        const contentType = res.headers.get("content-type") ?? "application/octet-stream";
        const blob = new Blob([buffer], { type: contentType });
        const blobUrl = createUrl(blob);
        const entry: CacheEntry = {
          key,
          blobUrl,
          size: buffer.byteLength,
          refCount: 0,
        };
        entries.set(key, entry);
        totalBytes += entry.size;
        evictUnused(key);
        return entry;
      })().finally(() => {
        inflight.delete(key);
      });
      inflight.set(key, pending);
    }

    const entry = await raceWithAbort(pending, acquireOptions?.signal);
    return makeHandle(entry, fragment);
  };

  const clear = () => {
    for (const entry of entries.values()) {
      revokeUrl(entry.blobUrl);
    }
    entries.clear();
    totalBytes = 0;
  };

  return {
    acquire,
    clear,
    isE2eeAssetUrl: (url: string) => isE2eeAssetUrl(url, checkOrigin),
  };
}

export const e2eeBlobCache = createE2eeBlobCache();
