// oxlint-disable effecttsgo/global-date -- pure cross-runtime E2EE HTTP tunnel codec shared with non-Effect clients.
import { buildHttpChunkNonce, hmacSha256, webCryptoAead, type E2eeAead } from "./crypto.ts";
import {
  E2EE_CLOCK_SKEW_SECONDS,
  E2EE_DEVICE_KEY_ID_BYTES,
  E2EE_HEADER_MAC_BYTES,
  E2EE_HTTP_CHUNK_FLAG_FINAL,
  E2EE_HTTP_CHUNK_FLAG_HEADER,
  E2EE_HTTP_CHUNK_HEADER_BYTES,
  E2EE_HTTP_MAX_CHUNK_PLAINTEXT_BYTES,
  E2EE_HTTP_MAX_HEADER_JSON_BYTES,
  E2EE_REQ_NONCE_BYTES,
  E2EE_TAG_BYTES,
  E2EE_VERSION,
  E2eeError,
  type E2eeDirection,
  bytesToUtf8,
  concatBytes,
  decodeUint32BE,
  encodeUint32BE,
  encodeUint64BE,
  equalBytes,
  fromBase64Url,
  toBase64Url,
  utf8ToBytes,
} from "./protocol.ts";

const HTTP_HEADER_MAC_DOMAIN = utf8ToBytes("snow-e2ee-v1-http-hdr|");

export interface ParsedE2eeHttpHeader {
  readonly version: number;
  readonly deviceKeyId: Uint8Array;
  readonly deviceKeyIdB64u: string;
  readonly reqNonce: Uint8Array;
  readonly reqNonceB64u: string;
  readonly unixSec: number;
  readonly mac: Uint8Array;
}

const computeHttpHeaderMac = (
  deviceKey: Uint8Array,
  deviceKeyId: Uint8Array,
  reqNonce: Uint8Array,
  unixSec: number,
): Uint8Array =>
  hmacSha256(
    deviceKey,
    concatBytes(HTTP_HEADER_MAC_DOMAIN, deviceKeyId, reqNonce, encodeUint64BE(BigInt(unixSec))),
  ).slice(0, E2EE_HEADER_MAC_BYTES);

export const formatE2eeHttpHeader = (input: {
  readonly deviceKey: Uint8Array;
  readonly deviceKeyId: Uint8Array;
  readonly reqNonce: Uint8Array;
  readonly unixSec?: number;
}): string => {
  if (input.deviceKeyId.byteLength !== E2EE_DEVICE_KEY_ID_BYTES) {
    throw new E2eeError("invalid_format", "Device key ID must be 16 bytes.");
  }
  if (input.reqNonce.byteLength !== E2EE_REQ_NONCE_BYTES) {
    throw new E2eeError("invalid_format", "Request nonce must be 16 bytes.");
  }
  const unixSec = input.unixSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(unixSec) || unixSec < 0) {
    throw new E2eeError("invalid_format", "Invalid unix timestamp.");
  }
  const mac = computeHttpHeaderMac(input.deviceKey, input.deviceKeyId, input.reqNonce, unixSec);
  return `v${E2EE_VERSION}.${toBase64Url(input.deviceKeyId)}.${toBase64Url(input.reqNonce)}.${String(unixSec)}.${toBase64Url(mac)}`;
};

export const parseE2eeHttpHeader = (headerValue: string): ParsedE2eeHttpHeader => {
  const parts = headerValue.trim().split(".");
  if (parts.length !== 5) {
    throw new E2eeError("invalid_format", "Malformed X-Snow-E2EE header.");
  }
  const [versionPart, deviceKeyIdB64u, reqNonceB64u, unixSecPart, macB64u] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (versionPart !== `v${E2EE_VERSION}`) {
    throw new E2eeError("invalid_version", `Unsupported E2EE HTTP header version: ${versionPart}`);
  }
  if (!/^\d+$/.test(unixSecPart)) {
    throw new E2eeError("invalid_format", "Invalid X-Snow-E2EE timestamp.");
  }
  const unixSec = Number(unixSecPart);
  if (!Number.isSafeInteger(unixSec)) {
    throw new E2eeError("invalid_format", "X-Snow-E2EE timestamp out of range.");
  }
  const deviceKeyId = fromBase64Url(deviceKeyIdB64u);
  const reqNonce = fromBase64Url(reqNonceB64u);
  const mac = fromBase64Url(macB64u);
  if (
    deviceKeyId.byteLength !== E2EE_DEVICE_KEY_ID_BYTES ||
    reqNonce.byteLength !== E2EE_REQ_NONCE_BYTES ||
    mac.byteLength !== E2EE_HEADER_MAC_BYTES
  ) {
    throw new E2eeError("invalid_format", "Invalid X-Snow-E2EE field length.");
  }
  return {
    version: E2EE_VERSION,
    deviceKeyId,
    deviceKeyIdB64u,
    reqNonce,
    reqNonceB64u,
    unixSec,
    mac,
  };
};

export const verifyE2eeHttpHeader = (input: {
  readonly parsed: ParsedE2eeHttpHeader;
  readonly deviceKey: Uint8Array;
  readonly nowSec?: number;
  readonly maxSkewSec?: number;
}): void => {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkewSec = input.maxSkewSec ?? E2EE_CLOCK_SKEW_SECONDS;
  if (Math.abs(nowSec - input.parsed.unixSec) > maxSkewSec) {
    throw new E2eeError("clock_skew", "HTTP header timestamp outside allowed window.");
  }
  const expectedMac = computeHttpHeaderMac(
    input.deviceKey,
    input.parsed.deviceKeyId,
    input.parsed.reqNonce,
    input.parsed.unixSec,
  );
  if (!equalBytes(input.parsed.mac, expectedMac)) {
    throw new E2eeError("auth_failed", "HTTP header MAC verification failed.");
  }
};

export type E2eeHttpHeaders = Readonly<Record<string, string | ReadonlyArray<string>>>;

export interface E2eeHttpRequestHeader {
  readonly method: string;
  readonly path: string;
  readonly headers: E2eeHttpHeaders;
}

export interface E2eeHttpResponseHeader {
  readonly status: number;
  readonly statusText?: string;
  readonly headers: E2eeHttpHeaders;
}

const buildHttpChunkAad = (
  reqNonce: Uint8Array,
  direction: E2eeDirection,
  flags: number,
  chunkIdx: number,
): Uint8Array => {
  if (reqNonce.byteLength !== E2EE_REQ_NONCE_BYTES) {
    throw new E2eeError("invalid_format", "Request nonce must be 16 bytes.");
  }
  const aad = new Uint8Array(E2EE_REQ_NONCE_BYTES + 1 + 1 + 4);
  aad.set(reqNonce, 0);
  aad[E2EE_REQ_NONCE_BYTES] = direction;
  aad[E2EE_REQ_NONCE_BYTES + 1] = flags;
  aad.set(encodeUint32BE(chunkIdx), E2EE_REQ_NONCE_BYTES + 2);
  return aad;
};

export const encodeHttpChunk = async (input: {
  readonly key: Uint8Array;
  readonly reqNonce: Uint8Array;
  readonly direction: E2eeDirection;
  readonly chunkIdx: number;
  readonly isHeader: boolean;
  readonly isFinal: boolean;
  readonly plaintext: Uint8Array;
  readonly aead?: E2eeAead;
}): Promise<Uint8Array> => {
  const maxBytes = input.isHeader
    ? E2EE_HTTP_MAX_HEADER_JSON_BYTES
    : E2EE_HTTP_MAX_CHUNK_PLAINTEXT_BYTES;
  if (input.plaintext.byteLength > maxBytes) {
    throw new E2eeError(
      "limit_exceeded",
      `HTTP chunk plaintext exceeds ${String(maxBytes)} bytes.`,
    );
  }
  const aead = input.aead ?? webCryptoAead;
  const flags =
    (input.isHeader ? E2EE_HTTP_CHUNK_FLAG_HEADER : 0) |
    (input.isFinal ? E2EE_HTTP_CHUNK_FLAG_FINAL : 0);
  const nonce = buildHttpChunkNonce(input.direction, input.chunkIdx);
  const aad = buildHttpChunkAad(input.reqNonce, input.direction, flags, input.chunkIdx);
  const ciphertextAndTag = await aead.seal(input.key, nonce, input.plaintext, aad);
  const framed = new Uint8Array(E2EE_HTTP_CHUNK_HEADER_BYTES + ciphertextAndTag.byteLength);
  framed.set(encodeUint32BE(ciphertextAndTag.byteLength), 0);
  framed[4] = flags;
  framed.set(encodeUint32BE(input.chunkIdx), 5);
  framed.set(ciphertextAndTag, E2EE_HTTP_CHUNK_HEADER_BYTES);
  return framed;
};

export interface DecodedHttpChunk {
  readonly isHeader: boolean;
  readonly isFinal: boolean;
  readonly chunkIdx: number;
  readonly plaintext: Uint8Array;
}

export async function* encryptHttpChunks(input: {
  readonly key: Uint8Array;
  readonly reqNonce: Uint8Array;
  readonly direction: E2eeDirection;
  readonly header: E2eeHttpRequestHeader | E2eeHttpResponseHeader;
  readonly body?: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  readonly aead?: E2eeAead;
}): AsyncGenerator<Uint8Array> {
  const headerBytes = utf8ToBytes(JSON.stringify(input.header));
  if (!input.body) {
    yield await encodeHttpChunk({
      key: input.key,
      reqNonce: input.reqNonce,
      direction: input.direction,
      chunkIdx: 0,
      isHeader: true,
      isFinal: true,
      plaintext: headerBytes,
      ...(input.aead ? { aead: input.aead } : {}),
    });
    return;
  }

  let headerEmitted = false;
  let chunkIdx = 1;
  let pending: Uint8Array | null = null;

  const flushPending = async (isFinal: boolean): Promise<Uint8Array> => {
    const data = pending!;
    pending = null;
    const idx = chunkIdx;
    chunkIdx += 1;
    return encodeHttpChunk({
      key: input.key,
      reqNonce: input.reqNonce,
      direction: input.direction,
      chunkIdx: idx,
      isHeader: false,
      isFinal,
      plaintext: data,
      ...(input.aead ? { aead: input.aead } : {}),
    });
  };

  for await (const rawPiece of input.body) {
    if (rawPiece.byteLength === 0) continue;
    let offset = 0;
    while (offset < rawPiece.byteLength) {
      const sliceEnd = Math.min(rawPiece.byteLength, offset + E2EE_HTTP_MAX_CHUNK_PLAINTEXT_BYTES);
      const slice = rawPiece.subarray(offset, sliceEnd);
      offset = sliceEnd;

      if (!headerEmitted) {
        headerEmitted = true;
        yield await encodeHttpChunk({
          key: input.key,
          reqNonce: input.reqNonce,
          direction: input.direction,
          chunkIdx: 0,
          isHeader: true,
          isFinal: false,
          plaintext: headerBytes,
          ...(input.aead ? { aead: input.aead } : {}),
        });
      }
      if (pending !== null) {
        yield await flushPending(false);
      }
      pending = slice;
    }
  }

  if (!headerEmitted) {
    yield await encodeHttpChunk({
      key: input.key,
      reqNonce: input.reqNonce,
      direction: input.direction,
      chunkIdx: 0,
      isHeader: true,
      isFinal: true,
      plaintext: headerBytes,
      ...(input.aead ? { aead: input.aead } : {}),
    });
    return;
  }
  if (pending !== null) {
    yield await flushPending(true);
  }
}

export class E2eeHttpChunkDecoder {
  private readonly key: Uint8Array;
  private readonly reqNonce: Uint8Array;
  private readonly direction: E2eeDirection;
  private readonly aead: E2eeAead;
  private buffer: Uint8Array = new Uint8Array(0);
  private expectedChunkIdx = 0;
  private finished = false;

  constructor(input: {
    readonly key: Uint8Array;
    readonly reqNonce: Uint8Array;
    readonly direction: E2eeDirection;
    readonly aead?: E2eeAead;
  }) {
    this.key = input.key;
    this.reqNonce = input.reqNonce;
    this.direction = input.direction;
    this.aead = input.aead ?? webCryptoAead;
  }

  async push(bytes: Uint8Array): Promise<ReadonlyArray<DecodedHttpChunk>> {
    if (bytes.byteLength === 0) return [];
    if (this.finished) {
      throw new E2eeError(
        "invalid_format",
        "Unexpected trailing bytes after final E2EE HTTP chunk.",
      );
    }
    this.buffer = this.buffer.byteLength === 0 ? bytes : concatBytes(this.buffer, bytes);
    const out: Array<DecodedHttpChunk> = [];

    while (this.buffer.byteLength >= E2EE_HTTP_CHUNK_HEADER_BYTES) {
      const chunkLen = decodeUint32BE(this.buffer, 0);
      const maxCipherLen =
        Math.max(E2EE_HTTP_MAX_CHUNK_PLAINTEXT_BYTES, E2EE_HTTP_MAX_HEADER_JSON_BYTES) +
        E2EE_TAG_BYTES;
      if (chunkLen < E2EE_TAG_BYTES || chunkLen > maxCipherLen) {
        throw new E2eeError(
          "limit_exceeded",
          `Invalid E2EE HTTP chunk length: ${String(chunkLen)}`,
        );
      }
      const totalBytes = E2EE_HTTP_CHUNK_HEADER_BYTES + chunkLen;
      if (this.buffer.byteLength < totalBytes) {
        break;
      }
      const flags = this.buffer[4]!;
      const chunkIdx = decodeUint32BE(this.buffer, 5);
      const isHeader = (flags & E2EE_HTTP_CHUNK_FLAG_HEADER) !== 0;
      const isFinal = (flags & E2EE_HTTP_CHUNK_FLAG_FINAL) !== 0;

      if (chunkIdx !== this.expectedChunkIdx) {
        throw new E2eeError(
          "replay",
          `Unexpected HTTP chunk index: expected ${String(this.expectedChunkIdx)}, got ${String(chunkIdx)}.`,
        );
      }
      if (chunkIdx === 0 && !isHeader) {
        throw new E2eeError("invalid_format", "First E2EE HTTP chunk must be a header chunk.");
      }
      if (chunkIdx > 0 && isHeader) {
        throw new E2eeError("invalid_format", "Only chunk 0 may carry the header flag.");
      }

      const ciphertextAndTag = this.buffer.subarray(E2EE_HTTP_CHUNK_HEADER_BYTES, totalBytes);
      const nonce = buildHttpChunkNonce(this.direction, chunkIdx);
      const aad = buildHttpChunkAad(this.reqNonce, this.direction, flags, chunkIdx);
      const plaintext = await this.aead.open(this.key, nonce, ciphertextAndTag, aad);

      this.buffer = this.buffer.subarray(totalBytes);
      this.expectedChunkIdx += 1;
      out.push({ isHeader, isFinal, chunkIdx, plaintext });

      if (isFinal) {
        this.finished = true;
        if (this.buffer.byteLength > 0) {
          throw new E2eeError(
            "invalid_format",
            "Unexpected trailing bytes after final E2EE HTTP chunk.",
          );
        }
        break;
      }
    }

    return out;
  }

  finish(): void {
    if (!this.finished || this.buffer.byteLength > 0) {
      throw new E2eeError("truncated", "E2EE HTTP stream ended before final chunk.");
    }
  }
}

export const parseHttpHeaderJson = <T extends E2eeHttpRequestHeader | E2eeHttpResponseHeader>(
  plaintext: Uint8Array,
): T => {
  try {
    return JSON.parse(bytesToUtf8(plaintext)) as T;
  } catch (cause) {
    throw new E2eeError("invalid_format", "Invalid E2EE HTTP header JSON.", { cause });
  }
};

export const encryptHttpMessage = async (input: {
  readonly key: Uint8Array;
  readonly reqNonce: Uint8Array;
  readonly direction: E2eeDirection;
  readonly header: E2eeHttpRequestHeader | E2eeHttpResponseHeader;
  readonly body?: Uint8Array;
  readonly aead?: E2eeAead;
}): Promise<Uint8Array> => {
  const chunks: Array<Uint8Array> = [];
  for await (const chunk of encryptHttpChunks({
    key: input.key,
    reqNonce: input.reqNonce,
    direction: input.direction,
    header: input.header,
    ...(input.body && input.body.byteLength > 0 ? { body: [input.body] } : {}),
    ...(input.aead ? { aead: input.aead } : {}),
  })) {
    chunks.push(chunk);
  }
  return concatBytes(...chunks);
};

export const decryptHttpMessage = async <
  THeader extends E2eeHttpRequestHeader | E2eeHttpResponseHeader,
>(input: {
  readonly key: Uint8Array;
  readonly reqNonce: Uint8Array;
  readonly direction: E2eeDirection;
  readonly ciphertext: Uint8Array;
  readonly aead?: E2eeAead;
}): Promise<{ readonly header: THeader; readonly body: Uint8Array }> => {
  const decoder = new E2eeHttpChunkDecoder({
    key: input.key,
    reqNonce: input.reqNonce,
    direction: input.direction,
    ...(input.aead ? { aead: input.aead } : {}),
  });
  const chunks = await decoder.push(input.ciphertext);
  decoder.finish();
  const first = chunks[0];
  if (!first || !first.isHeader) {
    throw new E2eeError("invalid_format", "Missing E2EE HTTP header chunk.");
  }
  const header = parseHttpHeaderJson<THeader>(first.plaintext);
  const body = concatBytes(...chunks.slice(1).map((chunk) => chunk.plaintext));
  return { header, body };
};
