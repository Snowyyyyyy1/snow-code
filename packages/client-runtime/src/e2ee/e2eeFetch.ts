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
  bytesToUtf8,
  concatBytes,
  toBase64Url,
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

// Quotes and line breaks escaped as browsers do, so a name cannot break out of its header.
const multipartName = (name: string) =>
  name.replace(/"/g, "%22").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

// React Native's FormData does not iterate; it lists parts, `{ string }` for a text field.
type ReactNativeFormData = {
  readonly getParts?: () => ReadonlyArray<{ readonly fieldName: string; readonly string?: string }>;
};

const formDataEntries = (form: FormData): ReadonlyArray<readonly [string, unknown]> => {
  if (Symbol.iterator in form) return [...(form as unknown as Iterable<[string, unknown]>)];
  const parts = (form as unknown as ReactNativeFormData).getParts?.();
  if (parts === undefined) {
    throw new E2eeError("invalid_format", "This runtime's FormData cannot be read.");
  }
  return parts.map((part) => [part.fieldName, part.string ?? part] as const);
};

/**
 * FormData as multipart bytes. Built here rather than by Response, which React Native cannot
 * serialize FormData with and Nitro's FormData is not.
 */
const encodeFormData = async (form: FormData) => {
  const boundary = `----T3E2eeFormBoundary${toBase64Url(randomBytes(12))}`;
  const parts: Array<Uint8Array> = [];
  for (const [name, value] of formDataEntries(form)) {
    let disposition = `form-data; name="${multipartName(name)}"`;
    let body: Uint8Array;
    let contentType = "";
    if (typeof value === "string") {
      body = utf8ToBytes(value);
    } else if (
      typeof Blob !== "undefined" &&
      value instanceof Blob &&
      typeof value.arrayBuffer === "function"
    ) {
      const fileName = (value as Blob & { readonly name?: unknown }).name;
      disposition += `; filename="${multipartName(typeof fileName === "string" ? fileName : "blob")}"`;
      contentType = `Content-Type: ${value.type || "application/octet-stream"}\r\n`;
      body = new Uint8Array(await value.arrayBuffer());
    } else {
      // React Native's `{ uri }` file parts and its Blobs cannot be read into bytes here.
      throw new E2eeError(
        "invalid_format",
        "An encrypted FormData body holds only strings and readable Blobs.",
      );
    }
    parts.push(
      utf8ToBytes(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n${contentType}\r\n`),
      body,
      utf8ToBytes("\r\n"),
    );
  }
  parts.push(utf8ToBytes(`--${boundary}--\r\n`));
  return { bytes: concatBytes(...parts), contentType: `multipart/form-data; boundary=${boundary}` };
};

// The body's bytes and the Content-Type fetch would have derived for it (a FormData boundary,
// a Blob's type), which the inner request needs when the caller set none.
const readBody = async (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
): Promise<{ readonly bytes: Uint8Array; readonly contentType: string | null } | undefined> => {
  const body = init?.body;
  if (body === undefined || body === null) {
    if (typeof Request !== "undefined" && input instanceof Request && input.body !== null) {
      return { bytes: new Uint8Array(await input.clone().arrayBuffer()), contentType: null };
    }
    return undefined;
  }
  // Not through Response: React Native's cannot produce an ArrayBuffer.
  if (typeof body === "string") {
    return { bytes: utf8ToBytes(body), contentType: "text/plain;charset=UTF-8" };
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return { bytes: new Uint8Array(await body.arrayBuffer()), contentType: body.type || null };
  }
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return {
      bytes: utf8ToBytes(body.toString()),
      contentType: "application/x-www-form-urlencoded;charset=UTF-8",
    };
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) return encodeFormData(body);
  if (body instanceof Uint8Array) return { bytes: body, contentType: null };
  if (body instanceof ArrayBuffer) return { bytes: new Uint8Array(body), contentType: null };
  if (ArrayBuffer.isView(body)) {
    return {
      bytes: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      contentType: null,
    };
  }
  const extracted = new Response(body);
  return {
    bytes: new Uint8Array(await extracted.arrayBuffer()),
    contentType: extracted.headers.get("content-type"),
  };
};

const toBodyBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

const responseHeaders = (header: E2eeHttpResponseHeader): Headers => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(header.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (typeof value === "string") {
      headers.set(name, value);
    }
  }
  return headers;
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

// React Native can stream fetch bodies while its global Response (whatwg-fetch) cannot carry one:
// it drops a ReadableStream body, so the wrapped response would read as empty.
let responseStreamSupport: boolean | undefined;
const canRespondWithStream = (): boolean =>
  (responseStreamSupport ??=
    typeof ReadableStream !== "undefined" && new Response(new ReadableStream()).body != null);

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

    const requestBody = await readBody(input, init);
    const bodyBytes = requestBody?.bytes;
    if (requestBody?.contentType != null && !mergedHeaders.has("content-type")) {
      mergedHeaders.set("content-type", requestBody.contentType);
    }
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
    const take = (chunks: ReadonlyArray<{ isHeader: boolean; plaintext: Uint8Array }>) => {
      for (const chunk of chunks) {
        if (chunk.isHeader) {
          responseHeader = parseHttpHeaderJson<E2eeHttpResponseHeader>(chunk.plaintext);
        } else if (chunk.plaintext.byteLength > 0) {
          responseBodyParts.push(chunk.plaintext);
        }
      }
      return responseHeader;
    };

    // A streamed body decrypts as it arrives, so a long response (a download, an event stream,
    // an MJPEG feed) is readable before it ends. Without stream support it is read whole.
    if (
      canRespondWithStream() &&
      outerRes.body != null &&
      typeof outerRes.body.getReader === "function"
    ) {
      const reader = outerRes.body.getReader();
      // A failed or bodiless response still holds the outer stream open until it is cancelled.
      const abandon = (reason?: unknown) => void reader.cancel(reason).catch(() => undefined);
      let header: E2eeHttpResponseHeader | undefined;
      try {
        while (header === undefined) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) header = take(await decoder.push(value));
        }
        if (header === undefined) {
          decoder.finish();
          throw new E2eeError("invalid_format", "Missing E2EE HTTP response header chunk.");
        }
      } catch (error) {
        abandon(error);
        throw error;
      }
      const bodiless = header.status === 204 || header.status === 304;
      if (bodiless) abandon();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of responseBodyParts.splice(0)) controller.enqueue(part);
        },
        // Reads until it has plaintext to hand over: an encrypted chunk can span several reads,
        // and a pull that settles without enqueueing is never called again.
        async pull(controller) {
          try {
            while (responseBodyParts.length === 0) {
              const { done, value } = await reader.read();
              if (done) {
                decoder.finish();
                return controller.close();
              }
              if (value && value.byteLength > 0) take(await decoder.push(value));
            }
            for (const part of responseBodyParts.splice(0)) controller.enqueue(part);
          } catch (error) {
            controller.error(error);
            abandon(error);
          }
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return new Response(bodiless ? null : body, {
        status: header.status,
        ...(header.statusText !== undefined ? { statusText: header.statusText } : {}),
        headers: responseHeaders(header),
      });
    }

    take(await decoder.push(await readResponseBytes(outerRes)));
    decoder.finish();

    if (responseHeader === undefined) {
      throw new E2eeError("invalid_format", "Missing E2EE HTTP response header chunk.");
    }
    const outHeaders = responseHeaders(responseHeader);

    const responseBytes = toBodyBuffer(concatBytes(...responseBodyParts));
    const status = responseHeader.status;
    const bodyForResponse = status === 204 || status === 304 ? null : responseBytes.buffer;

    const outResponse = new Response(bodyForResponse, {
      status,
      ...(responseHeader.statusText !== undefined ? { statusText: responseHeader.statusText } : {}),
      headers: outHeaders,
    });
    // React Native's whatwg-fetch Response lacks `body` (ReadableStream), throws on `arrayBuffer()`,
    // and decodes ArrayBuffer bodies byte-per-char in `text()` (and so `json()`), mangling UTF-8.
    if (bodyForResponse !== null && outResponse.body == null) {
      Object.defineProperty(outResponse, "arrayBuffer", {
        configurable: true,
        value: async () => responseBytes.buffer.slice(0),
      });
      Object.defineProperty(outResponse, "text", {
        configurable: true,
        value: async () => bytesToUtf8(responseBytes),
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
