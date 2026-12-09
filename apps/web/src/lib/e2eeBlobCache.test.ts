import { createE2eeFetch } from "@t3tools/client-runtime/e2ee/fetch";
import { webCryptoAead } from "@t3tools/shared/e2ee/crypto";
import { deriveHttpRequestKeys } from "@t3tools/shared/e2ee/handshake";
import {
  E2eeHttpChunkDecoder,
  encryptHttpChunks,
  parseE2eeHttpHeader,
  parseHttpHeaderJson,
  type E2eeHttpRequestHeader,
} from "@t3tools/shared/e2ee/httpTunnel";
import {
  E2EE_HTTP_CONTENT_TYPE,
  E2EE_HTTP_HEADER,
  E2EE_HTTP_TUNNEL_PATH,
  E2eeDirection,
  concatBytes,
  toBase64Url,
  utf8ToBytes,
} from "@t3tools/shared/e2ee/protocol";
import { describe, expect, it, vi } from "vite-plus/test";

import { createE2eeBlobCache, isE2eeAssetUrl } from "./e2eeBlobCache";

describe("e2eeBlobCache", () => {
  it("matches only /api/assets/* URLs on E2EE origins", () => {
    const isBound = (origin: string) => origin === "https://host.e2ee.test";
    expect(isE2eeAssetUrl("https://host.e2ee.test/api/assets/tok/photo.png", isBound)).toBe(true);
    expect(isE2eeAssetUrl("https://host.e2ee.test/api/projects", isBound)).toBe(false);
    expect(isE2eeAssetUrl("https://plain.test/api/assets/tok/photo.png", isBound)).toBe(false);
    expect(isE2eeAssetUrl("blob:https://app.test/123", isBound)).toBe(false);
  });

  it("passes non-E2EE URLs through without fetching or creating object URLs", async () => {
    const fetchFn = vi.fn<typeof globalThis.fetch>();
    const createObjectURL = vi.fn<(blob: Blob) => string>();
    const cache = createE2eeBlobCache({
      fetchFn,
      isE2eeOrigin: () => false,
      createObjectURL,
      revokeObjectURL: vi.fn(),
    });

    const acquired = await cache.acquire("https://plain.test/api/assets/tok/photo.png#page=2");
    expect(acquired.url).toBe("https://plain.test/api/assets/tok/photo.png#page=2");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    acquired.release();
  });

  it("deduplicates concurrent acquires, preserves fragments, and revokes evicted unused blob URLs", async () => {
    let counter = 0;
    const revoked: string[] = [];
    const fetchFn = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: {
          "content-type": url.endsWith(".html") ? "text/html; charset=utf-8" : "image/png",
        },
      });
    });

    const cache = createE2eeBlobCache({
      fetchFn,
      isE2eeOrigin: (origin) => origin === "https://host.e2ee.test",
      createObjectURL: () => `blob:test/${++counter}`,
      revokeObjectURL: (url) => revoked.push(url),
      maxEntries: 1,
    });

    const [a1, a2] = await Promise.all([
      cache.acquire("https://host.e2ee.test/api/assets/tok/a.png#frag"),
      cache.acquire("https://host.e2ee.test/api/assets/tok/a.png#other"),
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(a1.url).toBe("blob:test/1#frag");
    expect(a2.url).toBe("blob:test/1#other");

    // Still referenced, so acquiring a second entry must not revoke blob:test/1 yet.
    const b1 = await cache.acquire("https://host.e2ee.test/api/assets/tok/b.html");
    expect(b1.url).toBe("blob:test/2");
    expect(revoked).toEqual([]);

    // Releasing only one ref still keeps blob:test/1 alive.
    a1.release();
    expect(revoked).toEqual([]);

    // Releasing the last ref allows LRU eviction to revoke blob:test/1 immediately.
    a2.release();
    expect(revoked).toEqual(["blob:test/1"]);

    cache.clear();
    expect(revoked).toEqual(["blob:test/1", "blob:test/2"]);
  });

  it("decrypts E2EE media and HTML responses end-to-end through createE2eeFetch", async () => {
    const deviceKey = new Uint8Array(32).fill(7);
    const deviceKeyId = new Uint8Array(16).fill(9);
    const environmentId = "env-e2ee-web";
    const key = {
      environmentId,
      deviceKey,
      deviceKeyId,
      deviceKeyIdB64u: toBase64Url(deviceKeyId),
    };

    const observedPaths: string[] = [];
    const mockRelayFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      observedPaths.push(url.pathname);
      expect(url.pathname).toBe(E2EE_HTTP_TUNNEL_PATH);

      const rawHeader = new Headers(init?.headers).get(E2EE_HTTP_HEADER);
      expect(rawHeader).not.toBeNull();
      const parsedHeader = parseE2eeHttpHeader(rawHeader!);
      const { requestKey, responseKey } = deriveHttpRequestKeys({
        deviceKey,
        deviceKeyId,
        environmentId,
        reqNonce: parsedHeader.reqNonce,
      });

      const bodyBuffer =
        init?.body instanceof ArrayBuffer
          ? new Uint8Array(init.body)
          : ArrayBuffer.isView(init?.body)
            ? new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength)
            : new Uint8Array();
      const decoder = new E2eeHttpChunkDecoder({
        key: requestKey,
        reqNonce: parsedHeader.reqNonce,
        direction: E2eeDirection.ClientToServer,
        aead: webCryptoAead,
      });
      const chunks = await decoder.push(bodyBuffer);
      decoder.finish();
      const reqHeader = parseHttpHeaderJson<E2eeHttpRequestHeader>(chunks[0]!.plaintext);

      const isHtml = reqHeader.path.endsWith(".html");
      const payload = isHtml
        ? utf8ToBytes("<!doctype html><html><body><h1>Decrypted</h1></body></html>")
        : new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

      const encryptedParts: Uint8Array[] = [];
      for await (const chunk of encryptHttpChunks({
        key: responseKey,
        reqNonce: parsedHeader.reqNonce,
        direction: E2eeDirection.ServerToClient,
        header: {
          status: 200,
          headers: {
            "content-type": isHtml ? "text/html; charset=utf-8" : "image/png",
          },
        },
        body: [payload],
        aead: webCryptoAead,
      })) {
        encryptedParts.push(chunk);
      }

      const wireBytes = concatBytes(...encryptedParts);
      const wireBuffer = new Uint8Array(wireBytes.byteLength);
      wireBuffer.set(wireBytes);
      return new Response(wireBuffer.buffer, {
        status: 200,
        headers: { "content-type": E2EE_HTTP_CONTENT_TYPE },
      });
    };

    const e2eeFetch = createE2eeFetch(mockRelayFetch, {
      resolveKey: (origin) => (origin === "https://mini.relay.test" ? key : null),
      isOriginBound: (origin) => origin === "https://mini.relay.test",
      aead: webCryptoAead,
    });

    const createdBlobs: Blob[] = [];
    const revoked: string[] = [];
    const cache = createE2eeBlobCache({
      fetchFn: e2eeFetch,
      isE2eeOrigin: (origin) => origin === "https://mini.relay.test",
      createObjectURL: (blob) => {
        createdBlobs.push(blob);
        return `blob:decrypted/${createdBlobs.length}`;
      },
      revokeObjectURL: (url) => revoked.push(url),
    });

    const imageHandle = await cache.acquire("https://mini.relay.test/api/assets/tok/img.png");
    expect(imageHandle.url).toBe("blob:decrypted/1");
    expect(createdBlobs[0]?.type).toBe("image/png");
    expect(new Uint8Array(await createdBlobs[0]!.arrayBuffer())).toEqual(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    );

    const htmlResponse = await e2eeFetch("https://mini.relay.test/api/assets/tok/report.html");
    expect(htmlResponse.ok).toBe(true);
    expect(await htmlResponse.text()).toContain("<h1>Decrypted</h1>");
    expect(observedPaths).toEqual([E2EE_HTTP_TUNNEL_PATH, E2EE_HTTP_TUNNEL_PATH]);

    imageHandle.release();
    cache.clear();
    expect(revoked).toEqual(["blob:decrypted/1"]);
  });
});
