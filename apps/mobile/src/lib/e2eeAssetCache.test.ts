import { describe, expect, it, vi } from "vite-plus/test";

import {
  createE2eeAssetCache,
  type E2eeAssetCacheEntry,
  type E2eeAssetCacheFileSystem,
} from "./e2eeAssetCache";

function createMemoryFs() {
  let clock = 1000;
  const files = new Map<string, { bytes: Uint8Array; modificationTime: number }>();

  const fs: E2eeAssetCacheFileSystem = {
    async ensureDir() {},
    async list(): Promise<ReadonlyArray<E2eeAssetCacheEntry>> {
      return [...files.entries()].map(([name, meta]) => ({
        name,
        uri: `file:///cache/t3-e2ee-assets/${name}`,
        size: meta.bytes.byteLength,
        modificationTime: meta.modificationTime,
        remove: () => {
          files.delete(name);
        },
      }));
    },
    async findExisting(fileName) {
      const found = files.get(fileName);
      return found && found.bytes.byteLength > 0
        ? `file:///cache/t3-e2ee-assets/${fileName}`
        : null;
    },
    async write(fileName, bytes) {
      clock += 10;
      files.set(fileName, { bytes, modificationTime: clock });
      return `file:///cache/t3-e2ee-assets/${fileName}`;
    },
    async remove(fileName) {
      files.delete(fileName);
    },
  };

  return { fs, files };
}

const validKey = () => ({ environmentId: "env-1" });

describe("e2eeAssetCache", () => {
  it("passes non-E2EE origins and non-asset paths through without fetching", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>();
    const { fs } = createMemoryFs();
    const cache = createE2eeAssetCache({
      fetchFn,
      isE2eeOrigin: (origin) => origin === "https://e2ee.example.test",
      resolveKey: validKey,
      fileSystem: fs,
    });

    expect(await cache.resolve("https://plain.example.test/api/assets/a.png")).toBe(
      "https://plain.example.test/api/assets/a.png",
    );
    expect(await cache.resolve("https://e2ee.example.test/api/projects")).toBe(
      "https://e2ee.example.test/api/projects",
    );
    expect(await cache.resolve("file:///local/image.png")).toBe("file:///local/image.png");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("downloads, caches to disk, preserves fragments, and reuses disk entries across instances", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => {
      return new Response(pngBytes, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    });
    const { fs, files } = createMemoryFs();
    const isE2ee = (origin: string) => origin === "https://e2ee.example.test";

    const cache1 = createE2eeAssetCache({
      fetchFn,
      isE2eeOrigin: isE2ee,
      resolveKey: validKey,
      fileSystem: fs,
    });
    const uri1 = await cache1.resolve("https://e2ee.example.test/api/assets/123?token=a#page=2", {
      cacheKey: "attachment:123",
    });

    expect(uri1).toMatch(
      /^file:\/\/\/cache\/t3-e2ee-assets\/[0-9a-f]{8}-[0-9a-f]{32}\.png#page=2$/,
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith("https://e2ee.example.test/api/assets/123?token=a");
    expect(files.size).toBe(1);

    // Same cache instance with a re-minted token reuses the cached file via cacheKey.
    const uri2 = await cache1.resolve("https://e2ee.example.test/api/assets/123?token=b", {
      cacheKey: "attachment:123",
    });
    expect(uri2).toBe(uri1.replace("#page=2", ""));
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Fresh cache instance scans disk and reuses without re-fetching.
    const cache2 = createE2eeAssetCache({
      fetchFn,
      isE2eeOrigin: isE2ee,
      resolveKey: validKey,
      fileSystem: fs,
    });
    const uri3 = await cache2.resolve("https://e2ee.example.test/api/assets/123?token=c", {
      cacheKey: "attachment:123",
    });
    expect(uri3).toBe(uri2);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent in-flight fetches and isolates caller aborts", async () => {
    let resolveFetch!: (response: Response) => void;
    const fetchFn = vi.fn<typeof globalThis.fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const { fs } = createMemoryFs();
    const cache = createE2eeAssetCache({
      fetchFn,
      isE2eeOrigin: () => true,
      resolveKey: validKey,
      fileSystem: fs,
    });

    const controller = new AbortController();
    const first = cache.resolve("https://e2ee.example.test/api/assets/doc.pdf", {
      signal: controller.signal,
    });
    const second = cache.resolve("https://e2ee.example.test/api/assets/doc.pdf");

    controller.abort(new Error("caller-1-cancelled"));
    await expect(first).rejects.toThrow("caller-1-cancelled");

    resolveFetch(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "application/pdf" },
      }),
    );
    const resolved = await second;
    expect(resolved).toMatch(/\.pdf$/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("evicts oldest cached files when maxEntries or maxBytes is exceeded", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => {
      return new Response(new Uint8Array(10), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    });
    const { fs, files } = createMemoryFs();
    const cache = createE2eeAssetCache({
      fetchFn,
      isE2eeOrigin: () => true,
      resolveKey: validKey,
      fileSystem: fs,
      maxEntries: 2,
      maxBytes: 25,
    });

    const u1 = await cache.resolve("https://e2ee.example.test/api/assets/1");
    const u2 = await cache.resolve("https://e2ee.example.test/api/assets/2");
    const u3 = await cache.resolve("https://e2ee.example.test/api/assets/3");

    expect(files.size).toBe(2);
    const remaining = new Set(
      [...files.keys()].map((name) => `file:///cache/t3-e2ee-assets/${name}`),
    );
    expect(remaining.has(u1)).toBe(false);
    expect(remaining.has(u2)).toBe(true);
    expect(remaining.has(u3)).toBe(true);
  });

  it("refuses to serve cached plaintext after the device key is revoked", async () => {
    let revoked = false;
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    });
    const { fs, files } = createMemoryFs();
    const cache = createE2eeAssetCache({
      fetchFn,
      isE2eeOrigin: () => true,
      resolveKey: () => (revoked ? null : validKey()),
      fileSystem: fs,
    });

    await cache.resolve("https://e2ee.example.test/api/assets/123", {
      cacheKey: "attachment:123",
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(files.size).toBe(1);

    revoked = true;
    // The hit must not return the stale URI; the refetch stands in for e2eeFetch's
    // fail-closed `unknown_device` throw, and the stale file is evicted first.
    await cache.resolve("https://e2ee.example.test/api/assets/123", {
      cacheKey: "attachment:123",
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const names = [...files.keys()];
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^unbound-[0-9a-f]{32}\.png$/);
  });

  it("keeps serving cached files while the device key is valid", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    });
    const { fs } = createMemoryFs();
    const cache = createE2eeAssetCache({
      fetchFn,
      isE2eeOrigin: () => true,
      resolveKey: validKey,
      fileSystem: fs,
    });

    const uri = await cache.resolve("https://e2ee.example.test/api/assets/123");
    expect(await cache.resolve("https://e2ee.example.test/api/assets/123")).toBe(uri);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("purgeEnvironment drops only that environment's files and purge drops everything", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    });
    const { fs, files } = createMemoryFs();
    const environmentByOrigin: Record<string, string> = {
      "https://e2ee.example.test": "env-1",
      "https://other.example.test": "env-2",
    };
    const cache = createE2eeAssetCache({
      fetchFn,
      isE2eeOrigin: () => true,
      resolveKey: (origin) => {
        const environmentId = environmentByOrigin[origin];
        return environmentId === undefined ? null : { environmentId };
      },
      fileSystem: fs,
    });

    await cache.resolve("https://e2ee.example.test/api/assets/a", { cacheKey: "a" });
    await cache.resolve("https://other.example.test/api/assets/b", { cacheKey: "b" });
    expect(files.size).toBe(2);

    await cache.purgeEnvironment("env-1");
    expect(files.size).toBe(1);

    // The surviving environment still hits; the purged one re-fetches.
    await cache.resolve("https://other.example.test/api/assets/b", { cacheKey: "b" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await cache.resolve("https://e2ee.example.test/api/assets/a", { cacheKey: "a" });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(files.size).toBe(2);

    await cache.purge();
    expect(files.size).toBe(0);
  });
});
