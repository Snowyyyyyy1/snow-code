// oxlint-disable effecttsgo/global-date, effecttsgo/extends-native-error -- pure cross-runtime E2EE protocol module shared with non-Effect clients.
/**
 * [INPUT]: depends on standard byte encodings and the clock.
 * [OUTPUT]: provides E2EE paths, frame constants and the replay window.
 * [POS]: the single source of protocol constants for host and clients.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
export const E2EE_VERSION = 1 as const;

export const E2EE_HANDSHAKE_SUITES = ["v1", "v2-pq"] as const;
export type E2eeHandshakeSuite = (typeof E2EE_HANDSHAKE_SUITES)[number];
export const E2EE_DEFAULT_HANDSHAKE_SUITE: E2eeHandshakeSuite = "v2-pq";

export const E2EE_CIPHER_SUITES: Readonly<Record<E2eeHandshakeSuite, string>> = {
  v1: "X25519+PSK / AES-256-GCM",
  "v2-pq": "X25519+ML-KEM-768+PSK / AES-256-GCM",
};

export const formatE2eeCipherSuite = (suite: E2eeHandshakeSuite): string =>
  E2EE_CIPHER_SUITES[suite];

export const E2EE_MLKEM768_PUBLIC_KEY_BYTES = 1184;
export const E2EE_MLKEM768_SECRET_KEY_BYTES = 2400;
export const E2EE_MLKEM768_CIPHERTEXT_BYTES = 1088;
export const E2EE_MLKEM768_SHARED_SECRET_BYTES = 32;

export const E2EE_PREVIEW_PATH = "/_e2ee/v1/preview";
export const E2EE_SOCKET_PATH = "/_e2ee/v1/socket";
export const E2EE_HTTP_TUNNEL_PATH = "/_e2ee/v1/http";
export const E2EE_HANDSHAKE_PATH = "/_e2ee/v1/handshake";
export const E2EE_HTTP_CONTENT_TYPE = "application/vnd.snow.e2ee-v1";
export const E2EE_HTTP_HEADER = "x-snow-e2ee";
export const E2EE_WS_QUERY_PARAM = "e2ee";

export const E2EE_WS_INIT_TAG = 0x00;
export const E2EE_WS_INIT_BYTES = 65;
export const E2EE_WS_HEADER_BYTES = 10;

export const E2EE_AES_KEY_BYTES = 32;
export const E2EE_NONCE_BYTES = 12;
export const E2EE_TAG_BYTES = 16;
export const E2EE_DEVICE_KEY_ID_BYTES = 16;
export const E2EE_PAIRING_SECRET_BYTES = 32;
export const E2EE_REQ_NONCE_BYTES = 16;
export const E2EE_CONN_NONCE_BYTES = 16;
export const E2EE_CONN_ID_HASH_BYTES = 8;
export const E2EE_HEADER_MAC_BYTES = 16;
export const E2EE_WS_INIT_MAC_BYTES = 24;

export const E2EE_HTTP_CHUNK_HEADER_BYTES = 9;
export const E2EE_HTTP_MAX_CHUNK_PLAINTEXT_BYTES = 65_536;
export const E2EE_HTTP_MAX_HEADER_JSON_BYTES = 65_536;

export const E2EE_CLOCK_SKEW_SECONDS = 60;
const E2EE_REPLAY_TTL_SECONDS = 120;
const E2EE_REPLAY_MAX_ENTRIES = 16_384;

export const E2EE_WS_FLAG_DIR_S2C = 0x01;
export const E2EE_WS_FLAG_COMPRESSED = 0x02;

export const E2EE_HTTP_CHUNK_FLAG_HEADER = 0x01;
export const E2EE_HTTP_CHUNK_FLAG_FINAL = 0x02;

export const E2eeDirection = {
  ClientToServer: 0,
  ServerToClient: 1,
} as const;
export type E2eeDirection = (typeof E2eeDirection)[keyof typeof E2eeDirection];

export type E2eeErrorCode =
  | "invalid_format"
  | "invalid_version"
  | "invalid_direction"
  | "replay"
  | "clock_skew"
  | "auth_failed"
  | "truncated"
  | "limit_exceeded"
  | "unknown_device";

export class E2eeError extends Error {
  readonly code: E2eeErrorCode;

  constructor(code: E2eeErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "E2eeError";
    this.code = code;
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const utf8ToBytes = (text: string): Uint8Array => textEncoder.encode(text);

export const bytesToUtf8 = (bytes: Uint8Array): string => textDecoder.decode(bytes);

export const concatBytes = (...arrays: ReadonlyArray<Uint8Array>): Uint8Array => {
  let total = 0;
  for (const array of arrays) {
    total += array.byteLength;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const array of arrays) {
    result.set(array, offset);
    offset += array.byteLength;
  }
  return result;
};

export const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let index = 0; index < a.byteLength; index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
};

export const encodeUint32BE = (value: number): Uint8Array => {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new E2eeError("invalid_format", `Invalid uint32 value: ${String(value)}`);
  }
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
};

export const decodeUint32BE = (bytes: Uint8Array, offset = 0): number =>
  new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);

export const encodeUint64BE = (value: bigint): Uint8Array => {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new E2eeError("invalid_format", `Invalid uint64 value: ${value.toString()}`);
  }
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, false);
  return bytes;
};

export const decodeUint64BE = (bytes: Uint8Array, offset = 0): bigint =>
  new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, false);

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

export const toBase64Url = (bytes: Uint8Array): string => {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
  }
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

export const fromBase64Url = (value: string): Uint8Array => {
  if (!BASE64URL_PATTERN.test(value)) {
    throw new E2eeError("invalid_format", "Invalid base64url encoding.");
  }
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(value, "base64url"));
  }
  const padded =
    value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

export interface ReplayWindowOptions {
  readonly ttlSeconds?: number;
  readonly maxSkewSeconds?: number;
  readonly maxEntries?: number;
}

export class ReplayWindow {
  private readonly ttlSeconds: number;
  private readonly maxSkewSeconds: number;
  private readonly maxEntries: number;
  private readonly seen = new Map<string, number>();

  constructor(options: ReplayWindowOptions = {}) {
    this.ttlSeconds = options.ttlSeconds ?? E2EE_REPLAY_TTL_SECONDS;
    this.maxSkewSeconds = options.maxSkewSeconds ?? E2EE_CLOCK_SKEW_SECONDS;
    this.maxEntries = options.maxEntries ?? E2EE_REPLAY_MAX_ENTRIES;
  }

  checkAndRecord(key: string, unixSec: number, nowSec = Math.floor(Date.now() / 1000)): void {
    if (!Number.isSafeInteger(unixSec) || Math.abs(nowSec - unixSec) > this.maxSkewSeconds) {
      throw new E2eeError("clock_skew", "Timestamp outside allowed replay window.");
    }
    this.prune(nowSec);
    if (this.seen.has(key)) {
      throw new E2eeError("replay", "Duplicate nonce detected.");
    }
    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) {
        this.seen.delete(oldest);
      }
    }
    this.seen.set(key, nowSec + this.ttlSeconds);
  }

  get size(): number {
    return this.seen.size;
  }

  private prune(nowSec: number): void {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt > nowSec) break;
      this.seen.delete(key);
    }
  }
}
