import type { AuthConnectionKeyExchange } from "@t3tools/contracts";

/**
 * Node's TLS server API does not expose the negotiated group, so the host reads it from the
 * ServerHello it writes itself. These are the hybrid ML-KEM groups; any other group is classical.
 */
const POST_QUANTUM_GROUPS: ReadonlySet<number> = new Set([
  0x11eb, // SecP256r1MLKEM768
  0x11ec, // X25519MLKEM768
  0x11ed, // SecP384r1MLKEM1024
]);

const HANDSHAKE_RECORD = 22;
const CHANGE_CIPHER_SPEC_RECORD = 20;
const SERVER_HELLO = 2;
const KEY_SHARE_EXTENSION = 0x0033;
// RFC 8446 4.1.3: a ServerHello with this random is a HelloRetryRequest.
const HELLO_RETRY_REQUEST_RANDOM = Buffer.from(
  "cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c",
  "hex",
);

/** The key_share group of a ServerHello body, or undefined for a HelloRetryRequest or none. */
const serverHelloGroup = (body: Buffer): number | undefined => {
  if (body.length < 38 || body.subarray(2, 34).equals(HELLO_RETRY_REQUEST_RANDOM)) return undefined;
  let offset = 34;
  offset += 1 + body[offset]!; // legacy_session_id_echo
  offset += 2 + 1; // cipher_suite, legacy_compression_method
  if (offset + 2 > body.length) return undefined;
  const end = Math.min(body.length, offset + 2 + body.readUInt16BE(offset));
  for (offset += 2; offset + 4 <= end;) {
    const type = body.readUInt16BE(offset);
    const length = body.readUInt16BE(offset + 2);
    if (offset + 4 + length > end) return undefined;
    if (type === KEY_SHARE_EXTENSION && length >= 2) return body.readUInt16BE(offset + 4);
    offset += 4 + length;
  }
  return undefined;
};

/**
 * Reads the bytes a TLS server writes, chunk by chunk, until its ServerHello names a group. Stops
 * at the first record that is neither handshake nor ChangeCipherSpec, after which all is encrypted.
 */
export class ServerHelloKeyExchangeReader {
  #records = Buffer.alloc(0);
  #handshake = Buffer.alloc(0);
  #done = false;

  /** Returns the key exchange once the ServerHello is read, then undefined for every later chunk. */
  push(chunk: Uint8Array): AuthConnectionKeyExchange | undefined {
    if (this.#done) return undefined;
    this.#records = Buffer.concat([this.#records, chunk]);
    while (this.#records.length >= 5) {
      const type = this.#records[0]!;
      const length = this.#records.readUInt16BE(3);
      if (this.#records.length < 5 + length) return undefined;
      const fragment = this.#records.subarray(5, 5 + length);
      this.#records = this.#records.subarray(5 + length);
      if (type === CHANGE_CIPHER_SPEC_RECORD) continue;
      if (type !== HANDSHAKE_RECORD) {
        this.#done = true;
        return undefined;
      }
      this.#handshake = Buffer.concat([this.#handshake, fragment]);
      while (this.#handshake.length >= 4) {
        const messageLength = this.#handshake.readUIntBE(1, 3);
        if (this.#handshake.length < 4 + messageLength) break;
        const messageType = this.#handshake[0];
        const body = this.#handshake.subarray(4, 4 + messageLength);
        this.#handshake = this.#handshake.subarray(4 + messageLength);
        if (messageType !== SERVER_HELLO) continue;
        const group = serverHelloGroup(body);
        if (group === undefined) continue;
        this.#done = true;
        this.#records = Buffer.alloc(0);
        this.#handshake = Buffer.alloc(0);
        return POST_QUANTUM_GROUPS.has(group) ? "post-quantum" : "classical";
      }
    }
    return undefined;
  }
}
