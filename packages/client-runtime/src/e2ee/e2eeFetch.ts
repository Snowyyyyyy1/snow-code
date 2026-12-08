import { randomBytes, webCryptoAead, type E2eeAead } from "@t3tools/shared/e2ee/crypto";
import { deriveHttpRequestKeys } from "@t3tools/shared/e2ee/handshake";
import {
  E2eeHttpChunkDecoder,
  encryptHttpChunks,
  formatE2eeHttpHeader,
  parseHttpHeaderJson,
  type E2eeHttpRequestHeader,
  type E2eeHttpResponseHeader,
} from "@t3tools/shared/e2ee/httpTunnel";
import {
  E2EE_HANDSHAKE_PATH,
  E2EE_HTTP_CONTENT_TYPE,
  E2EE_HTTP_HEADER,
  E2EE_HTTP_TUNNEL_PATH,
  E2EE_REQ_NONCE_BYTES,
  E2eeDirection,
  E2eeError,
  concatBytes,
  utf8ToBytes,
} from "@t3tools/shared/e2ee/protocol";

import { revokeStoredClientKey, type E2eeClientKey } from "./e2eeKeyStore.ts";

const PLAINTEXT_BYPASS_PATHS = new Set([
  "/.well-known/t3/environment",
  "/healthz",
  E2EE_HANDSHAKE_PATH,
  E2EE_HTTP_TUNNEL_PATH,
]);

export interface CreateE2eeFetchOptions {
  readonly resolveKey: (origin: string) => Promise<E2eeClientKey | null> | E2eeClientKey | null;
  readonly isOriginBound?: (origin: string) => boolean;
  readonly onDeviceKeyRevoked?: (origin: string, key: E2eeClientKey) => Promise<void> | void;
  readonly aead?: E2eeAead;
}

const headersToRecord = (headers: Headers): Record<string, string> => {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
};

const readBodyBytes = async (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
): Promise<Uint8Array | undefined> => {
  const body = init?.body;
  if (body === undefined || body === null) {
    if (typeof Request !== "undefined" && input instanceof Request && input.body !== null) {
      return new Uint8Array(await input.clone().arrayBuffer());
    }
    return undefined;
  }
  if (typeof body === "string") return utf8ToBytes(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return utf8ToBytes(body.toString());
  }
  return new Uint8Array(await new Response(body).arrayBuffer());
};

const toBodyBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

const readResponseBytes = async (res: Response): Promise<Uint8Array> => {
  if (typeof res.arrayBuffer === "function") {
    try {
      return new Uint8Array(await res.arrayBuffer());
    } catch {
      // React Native whatwg-fetch throws "not implemented" on arrayBuffer(); fall through to blob().
    }
  }
  const blob = await res.blob();
  if (typeof blob.arrayBuffer === "function") {
    try {
      return new Uint8Array(await blob.arrayBuffer());
    } catch {
      // Fall through to FileReader on Hermes/RN.
    }
  }
  const FileReaderCtor = (
    globalThis as unknown as {
      readonly FileReader?: new () => {
        result: unknown;
        onloadend: (() => void) | null;
        onerror: (() => void) | null;
        readAsArrayBuffer: (blob: Blob) => void;
      };
    }
  ).FileReader;
  if (FileReaderCtor === undefined) {
    throw new E2eeError("invalid_format", "Failed to read binary E2EE HTTP response.");
  }
  return await new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReaderCtor();
    reader.onloadend = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new E2eeError("invalid_format", "Failed to read binary E2EE HTTP response."));
      }
    };
    reader.onerror = () =>
      reject(new E2eeError("invalid_format", "Failed to read binary E2EE HTTP response."));
    reader.readAsArrayBuffer(blob);
  });
};

export const createE2eeFetch = (
  baseFetch: typeof globalThis.fetch,
  options: CreateE2eeFetchOptions,
): typeof globalThis.fetch => {
  const aead = options.aead ?? webCryptoAead;

  const wrappedFetch: typeof globalThis.fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return baseFetch(input, init);
    }

    if (PLAINTEXT_BYPASS_PATHS.has(parsedUrl.pathname)) {
      return baseFetch(input, init);
    }

    const key = await options.resolveKey(parsedUrl.origin);
    if (key === null) {
      if (options.isOriginBound?.(parsedUrl.origin)) {
        throw new E2eeError(
          "unknown_device",
          `End-to-end encryption key is missing for ${parsedUrl.origin}. Pair this device again.`,
        );
      }
      return baseFetch(input, init);
    }

    const method = (
      init?.method ??
      (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET")
    ).toUpperCase();

    const mergedHeaders = new Headers(
      typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined,
    );
    if (init?.headers !== undefined) {
      new Headers(init.headers).forEach((value, name) => {
        mergedHeaders.set(name, value);
      });
    }

    const bodyBytes = await readBodyBytes(input, init);
    const reqNonce = randomBytes(E2EE_REQ_NONCE_BYTES);
    const { requestKey, responseKey } = deriveHttpRequestKeys({
      deviceKey: key.deviceKey,
      deviceKeyId: key.deviceKeyId,
      environmentId: key.environmentId,
      reqNonce,
    });
    const e2eeHeader = formatE2eeHttpHeader({
      deviceKey: key.deviceKey,
      deviceKeyId: key.deviceKeyId,
      reqNonce,
    });

    const innerHeaders = headersToRecord(mergedHeaders);
    if (innerHeaders.host === undefined) {
      innerHeaders.host = parsedUrl.host;
    }
    const innerHeader: E2eeHttpRequestHeader = {
      method,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      headers: innerHeaders,
    };

    const encryptedChunks: Array<Uint8Array> = [];
    for await (const chunk of encryptHttpChunks({
      key: requestKey,
      reqNonce,
      direction: E2eeDirection.ClientToServer,
      header: innerHeader,
      ...(bodyBytes !== undefined && bodyBytes.byteLength > 0 ? { body: [bodyBytes] } : {}),
      aead,
    })) {
      encryptedChunks.push(chunk);
    }
    const encryptedPayload = toBodyBuffer(concatBytes(...encryptedChunks));

    const tunnelUrl = new URL(E2EE_HTTP_TUNNEL_PATH, parsedUrl.origin).toString();
    const outerRes = await baseFetch(tunnelUrl, {
      method: "POST",
      headers: {
        "content-type": E2EE_HTTP_CONTENT_TYPE,
        [E2EE_HTTP_HEADER]: e2eeHeader,
      },
      body: encryptedPayload.buffer,
      ...(init?.signal !== undefined ? { signal: init.signal } : {}),
      ...(init?.cache !== undefined ? { cache: init.cache } : {}),
    });

    const outerContentType = outerRes.headers.get("content-type")?.toLowerCase() ?? "";
    if (!outerContentType.startsWith(E2EE_HTTP_CONTENT_TYPE)) {
      if (outerRes.status === 401) {
        let errorCode: unknown;
        try {
          const parsed = (await outerRes.clone().json()) as { readonly code?: unknown };
          errorCode = parsed?.code;
        } catch {
          errorCode = undefined;
        }
        if (errorCode === "unknown_device") {
          await revokeStoredClientKey(key);
          await options.onDeviceKeyRevoked?.(parsedUrl.origin, key);
          throw new E2eeError(
            "unknown_device",
            `End-to-end encryption device key was revoked for ${parsedUrl.origin}. Pair this device again.`,
          );
        }
      }
      return outerRes;
    }

    const decoder = new E2eeHttpChunkDecoder({
      key: responseKey,
      reqNonce,
      direction: E2eeDirection.ServerToClient,
      aead,
    });

    let responseHeader: E2eeHttpResponseHeader | undefined;
    const responseBodyParts: Array<Uint8Array> = [];

    if (outerRes.body !== null && typeof outerRes.body.getReader === "function") {
      const reader = outerRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const decoded = await decoder.push(value);
          for (const chunk of decoded) {
            if (chunk.isHeader) {
              responseHeader = parseHttpHeaderJson<E2eeHttpResponseHeader>(chunk.plaintext);
            } else if (chunk.plaintext.byteLength > 0) {
              responseBodyParts.push(chunk.plaintext);
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const allBytes = await readResponseBytes(outerRes);
      const decoded = await decoder.push(allBytes);
      for (const chunk of decoded) {
        if (chunk.isHeader) {
          responseHeader = parseHttpHeaderJson<E2eeHttpResponseHeader>(chunk.plaintext);
        } else if (chunk.plaintext.byteLength > 0) {
          responseBodyParts.push(chunk.plaintext);
        }
      }
    }
    decoder.finish();

    if (responseHeader === undefined) {
      throw new E2eeError("invalid_format", "Missing E2EE HTTP response header chunk.");
    }

    const outHeaders = new Headers();
    for (const [name, value] of Object.entries(responseHeader.headers)) {
      if (Array.isArray(value)) {
        for (const item of value) outHeaders.append(name, item);
      } else if (typeof value === "string") {
        outHeaders.set(name, value);
      }
    }

    const responseBytes = toBodyBuffer(concatBytes(...responseBodyParts));
    const status = responseHeader.status;
    const bodyForResponse = status === 204 || status === 304 ? null : responseBytes.buffer;

    const outResponse = new Response(bodyForResponse, {
      status,
      ...(responseHeader.statusText !== undefined ? { statusText: responseHeader.statusText } : {}),
      headers: outHeaders,
    });
    // React Native's whatwg-fetch Response lacks `body` (ReadableStream) and throws on `arrayBuffer()`.
    if (bodyForResponse !== null && outResponse.body == null) {
      Object.defineProperty(outResponse, "arrayBuffer", {
        configurable: true,
        value: async () => responseBytes.buffer.slice(0),
      });
      if (typeof ReadableStream !== "undefined") {
        Object.defineProperty(outResponse, "body", {
          configurable: true,
          get: () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                if (responseBytes.byteLength > 0) controller.enqueue(responseBytes);
                controller.close();
              },
            }),
        });
      }
    }
    return outResponse;
  };

  return wrappedFetch;
};
