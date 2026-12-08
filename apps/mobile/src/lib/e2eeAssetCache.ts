import { e2eeFetch, isE2eeOrigin } from "./e2eeFetch";

const E2EE_ASSET_CACHE_DIR = "t3-e2ee-assets";
const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;

const EXTENSION_BY_MIME_TYPE: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/avif": ".avif",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
  "application/pdf": ".pdf",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/webm": ".weba",
  "audio/aac": ".aac",
  "audio/flac": ".flac",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "text/html": ".html",
  "text/plain": ".txt",
  "application/json": ".json",
  "application/zip": ".zip",
};

export interface E2eeAssetCacheEntry {
  readonly name: string;
  readonly uri: string;
  readonly size: number;
  readonly modificationTime: number;
  readonly remove: () => void;
}

export interface E2eeAssetCacheFileSystem {
  readonly ensureDir: () => Promise<void>;
  readonly list: () => Promise<ReadonlyArray<E2eeAssetCacheEntry>>;
  readonly findExisting: (fileName: string) => Promise<string | null>;
  readonly write: (fileName: string, bytes: Uint8Array) => Promise<string>;
}

export interface CreateE2eeAssetCacheOptions {
  readonly fetchFn?: typeof globalThis.fetch;
  readonly isE2eeOrigin?: (url: string) => boolean;
  readonly fileSystem?: E2eeAssetCacheFileSystem;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
}

export interface ResolveE2eeAssetOptions {
  readonly cacheKey?: string;
  readonly signal?: AbortSignal;
}

function splitFragment(url: string): readonly [baseUrl: string, fragment: string] {
  const hashIndex = url.indexOf("#");
  return hashIndex === -1 ? [url, ""] : [url.slice(0, hashIndex), url.slice(hashIndex)];
}

function fnv1a32(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function hashCacheKey(key: string): string {
  return (
    fnv1a32(key, 0x811c9dc5) +
    fnv1a32(`1:${key}`, 0x9e3779b9) +
    fnv1a32(`2:${key}`, 0x85ebca6b) +
    fnv1a32(`3:${key}`, 0xc2b2ae35)
  );
}

function extensionFromContentType(contentType: string | null): string | null {
  if (!contentType) return null;
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return EXTENSION_BY_MIME_TYPE[mime] ?? null;
}

function extractExtension(value: string | null | undefined): string | null {
  if (!value) return null;
  const basename = value.split(/[\\/]/).at(-1) ?? "";
  const match = /\.[a-z0-9]{1,10}$/i.exec(basename);
  return match && match.index > 0 ? match[0].toLowerCase() : null;
}

function extensionFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return (
      extractExtension(parsed.pathname) ??
      extractExtension(parsed.searchParams.get("name")) ??
      extractExtension(parsed.searchParams.get("filename")) ??
      extractExtension(parsed.searchParams.get("path"))
    );
  } catch {
    return null;
  }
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

function createExpoAssetCacheFileSystem(): E2eeAssetCacheFileSystem {
  const loadFs = () => import("expo-file-system");
  return {
    async ensureDir() {
      const { Directory, Paths } = await loadFs();
      const dir = new Directory(Paths.cache, E2EE_ASSET_CACHE_DIR);
      dir.create({ idempotent: true, intermediates: true });
    },
    async list() {
      const { Directory, File, Paths } = await loadFs();
      const dir = new Directory(Paths.cache, E2EE_ASSET_CACHE_DIR);
      if (!dir.exists) return [];
      const entries: Array<E2eeAssetCacheEntry> = [];
      for (const entry of dir.list()) {
        if (!(entry instanceof File)) continue;
        entries.push({
          name: entry.name,
          uri: entry.uri,
          size: entry.size ?? 0,
          modificationTime: entry.modificationTime ?? 0,
          remove: () => {
            try {
              if (entry.exists) entry.delete();
            } catch {
              // Ignore concurrent removal.
            }
          },
        });
      }
      return entries;
    },
    async findExisting(fileName) {
      const { Directory, File, Paths } = await loadFs();
      const dir = new Directory(Paths.cache, E2EE_ASSET_CACHE_DIR);
      const file = new File(dir, fileName);
      return file.exists && (file.size ?? 0) > 0 ? file.uri : null;
    },
    async write(fileName, bytes) {
      const { Directory, File, Paths } = await loadFs();
      const dir = new Directory(Paths.cache, E2EE_ASSET_CACHE_DIR);
      dir.create({ idempotent: true, intermediates: true });
      const file = new File(dir, fileName);
      file.write(bytes);
      return file.uri;
    },
  };
}

export function createE2eeAssetCache(options?: CreateE2eeAssetCacheOptions) {
  const fetchFn = options?.fetchFn ?? e2eeFetch;
  const checkOrigin = options?.isE2eeOrigin ?? isE2eeOrigin;
  const fs = options?.fileSystem ?? createExpoAssetCacheFileSystem();
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;

  const memoryIndex = new Map<string, { readonly fileName: string; readonly uri: string }>();
  const inflight = new Map<string, Promise<string>>();
  let diskScanPromise: Promise<void> | null = null;

  const ensureDiskScanned = async () => {
    if (diskScanPromise === null) {
      diskScanPromise = fs
        .list()
        .then((entries) => {
          for (const entry of entries) {
            const dot = entry.name.indexOf(".");
            if (dot <= 0) continue;
            const key = entry.name.slice(0, dot);
            if (!memoryIndex.has(key)) {
              memoryIndex.set(key, { fileName: entry.name, uri: entry.uri });
            }
          }
        })
        .catch(() => {
          diskScanPromise = null;
        });
    }
    await diskScanPromise;
  };

  const prune = async (keepFileName: string) => {
    try {
      const entries = [...(await fs.list())];
      let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
      if (entries.length <= maxEntries && totalBytes <= maxBytes) return;
      // Oldest files first; keep the entry that was just written.
      entries.sort((a, b) => a.modificationTime - b.modificationTime);
      let remainingCount = entries.length;
      for (const entry of entries) {
        if (remainingCount <= maxEntries && totalBytes <= maxBytes) break;
        if (entry.name === keepFileName) continue;
        entry.remove();
        remainingCount -= 1;
        totalBytes -= entry.size;
        const dot = entry.name.indexOf(".");
        if (dot > 0) {
          const key = entry.name.slice(0, dot);
          if (memoryIndex.get(key)?.fileName === entry.name) {
            memoryIndex.delete(key);
          }
        }
      }
    } catch {
      // Cache pruning is best-effort.
    }
  };

  const resolve = async (
    url: string,
    resolveOptions?: ResolveE2eeAssetOptions,
  ): Promise<string> => {
    const [baseUrl, fragment] = splitFragment(url);
    if (!isE2eeAssetUrl(baseUrl, checkOrigin)) {
      return url;
    }

    const key = hashCacheKey(resolveOptions?.cacheKey ?? baseUrl);
    const cached = memoryIndex.get(key);
    if (cached !== undefined) {
      const existing = await fs.findExisting(cached.fileName);
      if (existing !== null) {
        return existing + fragment;
      }
      memoryIndex.delete(key);
    }

    await raceWithAbort(ensureDiskScanned(), resolveOptions?.signal);
    const scanned = memoryIndex.get(key);
    if (scanned !== undefined) {
      const existing = await fs.findExisting(scanned.fileName);
      if (existing !== null) {
        return existing + fragment;
      }
      memoryIndex.delete(key);
    }

    let pending = inflight.get(key);
    if (pending === undefined) {
      pending = (async () => {
        const res = await fetchFn(baseUrl);
        if (!res.ok) {
          throw new Error(`E2EE asset fetch failed (${res.status}).`);
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        const ext =
          extensionFromContentType(res.headers.get("content-type")) ??
          extensionFromUrl(baseUrl) ??
          ".bin";
        await fs.ensureDir();
        const fileName = `${key}${ext}`;
        const uri = await fs.write(fileName, bytes);
        memoryIndex.set(key, { fileName, uri });
        await prune(fileName);
        return uri;
      })().finally(() => {
        inflight.delete(key);
      });
      inflight.set(key, pending);
    }

    const resolvedUri = await raceWithAbort(pending, resolveOptions?.signal);
    return resolvedUri + fragment;
  };

  return {
    resolve,
    isE2eeAssetUrl: (url: string) => isE2eeAssetUrl(url, checkOrigin),
  };
}

export const e2eeAssetCache = createE2eeAssetCache();

export function resolveE2eeAssetUri(
  url: string,
  options?: ResolveE2eeAssetOptions,
): Promise<string> {
  return e2eeAssetCache.resolve(url, options);
}
