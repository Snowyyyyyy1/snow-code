// oxlint-disable effecttsgo/global-date -- pure cross-runtime E2EE frame codec shared with non-Effect clients.
import { buildWsNonce, hmacSha256, webCryptoAead, type E2eeAead } from "./crypto.ts";
import {
  E2EE_CLOCK_SKEW_SECONDS,
  E2EE_CONN_ID_HASH_BYTES,
  E2EE_CONN_NONCE_BYTES,
  E2EE_DEVICE_KEY_ID_BYTES,
  E2EE_TAG_BYTES,
  E2EE_VERSION,
  E2EE_WS_FLAG_COMPRESSED,
  E2EE_WS_FLAG_DIR_S2C,
  E2EE_WS_HEADER_BYTES,
  E2EE_WS_INIT_BYTES,
  E2EE_WS_INIT_MAC_BYTES,
  E2EE_WS_INIT_TAG,
  E2eeDirection,
  E2eeError,
  concatBytes,
  decodeUint64BE,
  encodeUint64BE,
  equalBytes,
  utf8ToBytes,
} from "./protocol.ts";

const WS_INIT_DOMAIN = utf8ToBytes("ws-init");

const computeWsInitMac = (
  deviceKey: Uint8Array,
  deviceKeyId: Uint8Array,
  connNonce: Uint8Array,
  unixSec: number,
): Uint8Array =>
  hmacSha256(
    deviceKey,
    concatBytes(WS_INIT_DOMAIN, deviceKeyId, connNonce, encodeUint64BE(BigInt(unixSec))),
  ).slice(0, E2EE_WS_INIT_MAC_BYTES);

export interface ParsedWsInitFrame {
  readonly deviceKeyId: Uint8Array;
  readonly connNonce: Uint8Array;
  readonly unixSec: number;
  readonly mac: Uint8Array;
}

export const encodeWsInitFrame = (input: {
  readonly deviceKey: Uint8Array;
  readonly deviceKeyId: Uint8Array;
  readonly connNonce: Uint8Array;
  readonly unixSec?: number;
}): Uint8Array => {
  if (input.deviceKeyId.byteLength !== E2EE_DEVICE_KEY_ID_BYTES) {
    throw new E2eeError("invalid_format", "Device key ID must be 16 bytes.");
  }
  if (input.connNonce.byteLength !== E2EE_CONN_NONCE_BYTES) {
    throw new E2eeError("invalid_format", "Connection nonce must be 16 bytes.");
  }
  const unixSec = input.unixSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(unixSec) || unixSec < 0) {
    throw new E2eeError("invalid_format", "Invalid unix timestamp.");
  }
  const mac = computeWsInitMac(input.deviceKey, input.deviceKeyId, input.connNonce, unixSec);
  const frame = new Uint8Array(E2EE_WS_INIT_BYTES);
  frame[0] = E2EE_WS_INIT_TAG;
  frame.set(input.deviceKeyId, 1);
  frame.set(input.connNonce, 1 + E2EE_DEVICE_KEY_ID_BYTES);
  frame.set(encodeUint64BE(BigInt(unixSec)), 1 + E2EE_DEVICE_KEY_ID_BYTES + E2EE_CONN_NONCE_BYTES);
  frame.set(mac, 1 + E2EE_DEVICE_KEY_ID_BYTES + E2EE_CONN_NONCE_BYTES + 8);
  return frame;
};

export const parseWsInitFrame = (frame: Uint8Array): ParsedWsInitFrame => {
  if (frame.byteLength !== E2EE_WS_INIT_BYTES || frame[0] !== E2EE_WS_INIT_TAG) {
    throw new E2eeError("invalid_format", "Malformed E2EE WebSocket init frame.");
  }
  const deviceKeyId = frame.slice(1, 1 + E2EE_DEVICE_KEY_ID_BYTES);
  const connNonce = frame.slice(
    1 + E2EE_DEVICE_KEY_ID_BYTES,
    1 + E2EE_DEVICE_KEY_ID_BYTES + E2EE_CONN_NONCE_BYTES,
  );
  const unixSecBig = decodeUint64BE(frame, 1 + E2EE_DEVICE_KEY_ID_BYTES + E2EE_CONN_NONCE_BYTES);
  if (unixSecBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new E2eeError("invalid_format", "WebSocket init timestamp out of range.");
  }
  const mac = frame.slice(1 + E2EE_DEVICE_KEY_ID_BYTES + E2EE_CONN_NONCE_BYTES + 8);
  return {
    deviceKeyId,
    connNonce,
    unixSec: Number(unixSecBig),
    mac,
  };
};

export const verifyWsInitFrame = (input: {
  readonly parsed: ParsedWsInitFrame;
  readonly deviceKey: Uint8Array;
  readonly nowSec?: number;
  readonly maxSkewSec?: number;
}): void => {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkewSec = input.maxSkewSec ?? E2EE_CLOCK_SKEW_SECONDS;
  if (Math.abs(nowSec - input.parsed.unixSec) > maxSkewSec) {
    throw new E2eeError("clock_skew", "WebSocket init timestamp outside allowed window.");
  }
  const expectedMac = computeWsInitMac(
    input.deviceKey,
    input.parsed.deviceKeyId,
    input.parsed.connNonce,
    input.parsed.unixSec,
  );
  if (!equalBytes(input.parsed.mac, expectedMac)) {
    throw new E2eeError("auth_failed", "WebSocket init MAC verification failed.");
  }
};

const buildWsAad = (
  version: number,
  flags: number,
  seqBytes: Uint8Array,
  connIdHash: Uint8Array,
): Uint8Array => {
  if (connIdHash.byteLength !== E2EE_CONN_ID_HASH_BYTES) {
    throw new E2eeError("invalid_format", "Connection ID hash must be 8 bytes.");
  }
  const aad = new Uint8Array(E2EE_WS_HEADER_BYTES + E2EE_CONN_ID_HASH_BYTES);
  aad[0] = version;
  aad[1] = flags;
  aad.set(seqBytes, 2);
  aad.set(connIdHash, 10);
  return aad;
};

export const sealWsFrame = async (input: {
  readonly key: Uint8Array;
  readonly direction: E2eeDirection;
  readonly seq: bigint;
  readonly connIdHash: Uint8Array;
  readonly plaintext: Uint8Array;
  readonly compressed?: boolean;
  readonly aead?: E2eeAead;
}): Promise<Uint8Array> => {
  const aead = input.aead ?? webCryptoAead;
  const flags =
    (input.direction === E2eeDirection.ServerToClient ? E2EE_WS_FLAG_DIR_S2C : 0) |
    (input.compressed ? E2EE_WS_FLAG_COMPRESSED : 0);
  const seqBytes = encodeUint64BE(input.seq);
  const nonce = buildWsNonce(input.direction, input.seq);
  const aad = buildWsAad(E2EE_VERSION, flags, seqBytes, input.connIdHash);
  const ciphertextAndTag = await aead.seal(input.key, nonce, input.plaintext, aad);
  const frame = new Uint8Array(E2EE_WS_HEADER_BYTES + ciphertextAndTag.byteLength);
  frame[0] = E2EE_VERSION;
  frame[1] = flags;
  frame.set(seqBytes, 2);
  frame.set(ciphertextAndTag, E2EE_WS_HEADER_BYTES);
  return frame;
};

export interface OpenedWsFrame {
  readonly plaintext: Uint8Array;
  readonly compressed: boolean;
  readonly seq: bigint;
}

export const openWsFrame = async (input: {
  readonly key: Uint8Array;
  readonly expectedDirection: E2eeDirection;
  readonly expectedSeq: bigint;
  readonly connIdHash: Uint8Array;
  readonly frame: Uint8Array;
  readonly aead?: E2eeAead;
}): Promise<OpenedWsFrame> => {
  const aead = input.aead ?? webCryptoAead;
  if (input.frame.byteLength < E2EE_WS_HEADER_BYTES + E2EE_TAG_BYTES) {
    throw new E2eeError("invalid_format", "E2EE WebSocket frame is too short.");
  }
  const version = input.frame[0]!;
  if (version !== E2EE_VERSION) {
    throw new E2eeError("invalid_version", `Unsupported E2EE frame version: ${String(version)}`);
  }
  const flags = input.frame[1]!;
  const direction: E2eeDirection =
    (flags & E2EE_WS_FLAG_DIR_S2C) !== 0
      ? E2eeDirection.ServerToClient
      : E2eeDirection.ClientToServer;
  if (direction !== input.expectedDirection) {
    throw new E2eeError("invalid_direction", "E2EE WebSocket frame direction mismatch.");
  }
  const seqBytes = input.frame.subarray(2, E2EE_WS_HEADER_BYTES);
  const seq = decodeUint64BE(seqBytes, 0);
  if (seq !== input.expectedSeq) {
    throw new E2eeError(
      "replay",
      `Unexpected E2EE WebSocket sequence: expected ${input.expectedSeq.toString()}, got ${seq.toString()}.`,
    );
  }
  const nonce = buildWsNonce(direction, seq);
  const aad = buildWsAad(version, flags, seqBytes, input.connIdHash);
  const ciphertextAndTag = input.frame.subarray(E2EE_WS_HEADER_BYTES);
  const plaintext = await aead.open(input.key, nonce, ciphertextAndTag, aad);
  return {
    plaintext,
    compressed: (flags & E2EE_WS_FLAG_COMPRESSED) !== 0,
    seq,
  };
};

export class E2eeWsChannel {
  private sendSeq = 0n;
  private recvSeq = 0n;
  private sealQueue: Promise<void> = Promise.resolve();
  private openQueue: Promise<void> = Promise.resolve();
  private readonly sendKey: Uint8Array;
  private readonly recvKey: Uint8Array;
  private readonly sendDirection: E2eeDirection;
  private readonly recvDirection: E2eeDirection;
  private readonly connIdHash: Uint8Array;
  private readonly aead: E2eeAead;

  constructor(input: {
    readonly role: "client" | "server";
    readonly clientToServerKey: Uint8Array;
    readonly serverToClientKey: Uint8Array;
    readonly connIdHash: Uint8Array;
    readonly aead?: E2eeAead;
  }) {
    if (input.role === "client") {
      this.sendKey = input.clientToServerKey;
      this.recvKey = input.serverToClientKey;
      this.sendDirection = E2eeDirection.ClientToServer;
      this.recvDirection = E2eeDirection.ServerToClient;
    } else {
      this.sendKey = input.serverToClientKey;
      this.recvKey = input.clientToServerKey;
      this.sendDirection = E2eeDirection.ServerToClient;
      this.recvDirection = E2eeDirection.ClientToServer;
    }
    this.connIdHash = input.connIdHash;
    this.aead = input.aead ?? webCryptoAead;
  }

  seal(plaintext: Uint8Array, options?: { readonly compressed?: boolean }): Promise<Uint8Array> {
    const run = this.sealQueue.then(async () => {
      const seq = this.sendSeq;
      this.sendSeq += 1n;
      return sealWsFrame({
        key: this.sendKey,
        direction: this.sendDirection,
        seq,
        connIdHash: this.connIdHash,
        plaintext,
        ...(options?.compressed ? { compressed: true } : {}),
        aead: this.aead,
      });
    });
    this.sealQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  open(frame: Uint8Array): Promise<OpenedWsFrame> {
    const run = this.openQueue.then(async () => {
      const opened = await openWsFrame({
        key: this.recvKey,
        expectedDirection: this.recvDirection,
        expectedSeq: this.recvSeq,
        connIdHash: this.connIdHash,
        frame,
        aead: this.aead,
      });
      this.recvSeq += 1n;
      return opened;
    });
    this.openQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/**
 * A message on the socket gateway (`E2EE_SOCKET_PATH`). One leading byte says what the rest is,
 * because the encrypted frames are all binary and the tunnelled routes send both text and bytes.
 */
export const GatewayMessage = {
  Text: 0,
  Binary: 1,
  /** Client to server, first: the JSON `{ path }` of the route to open, ticket included. */
  Open: 2,
  /** Server to client: the route accepted the upgrade. */
  Ready: 3,
  /** Either way: the JSON `{ code, reason }` the other side closed with. */
  Close: 4,
} as const;
export type GatewayMessage = (typeof GatewayMessage)[keyof typeof GatewayMessage];

export const encodeGatewayMessage = (kind: GatewayMessage, payload: Uint8Array | string) =>
  concatBytes(Uint8Array.of(kind), typeof payload === "string" ? utf8ToBytes(payload) : payload);

export const decodeGatewayMessage = (bytes: Uint8Array) => {
  const kind = bytes[0];
  if (kind === undefined || kind > GatewayMessage.Close) {
    throw new E2eeError("invalid_format", "Unknown E2EE socket gateway message.");
  }
  return { kind: kind as GatewayMessage, payload: bytes.subarray(1) };
};
