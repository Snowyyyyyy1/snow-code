const RECORD_HEADER_BYTES = 5;
const HANDSHAKE_HEADER_BYTES = 4;
const CONTENT_TYPE_HANDSHAKE = 22;
const HANDSHAKE_TYPE_CLIENT_HELLO = 1;
const MAX_PLAINTEXT_RECORD_BYTES = 16_384;
const EXTENSION_SERVER_NAME = 0;
const SERVER_NAME_TYPE_HOST = 0;
const RANDOM_BYTES = 32;

export type ClientHelloState =
  | { readonly _tag: "Incomplete" }
  | { readonly _tag: "Complete"; readonly serverName: string | null; readonly helloBytes: number }
  | { readonly _tag: "Invalid"; readonly reason: string };

const INCOMPLETE: ClientHelloState = { _tag: "Incomplete" };
const invalid = (reason: string): ClientHelloState => ({ _tag: "Invalid", reason });

/**
 * Buffers a client's first bytes until its ClientHello is whole, however TCP segments and TLS
 * records split it. Holds every byte received so the relay can replay them to the host unchanged.
 */
export class ClientHelloBuffer {
  readonly #maxBytes: number;
  #bytes: Buffer;
  #length = 0;
  #recordsEnd = 0;
  #handshake: Array<Buffer> = [];
  #handshakeLength = 0;
  #state: ClientHelloState = INCOMPLETE;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
    this.#bytes = Buffer.allocUnsafe(Math.min(2048, maxBytes));
  }

  get received(): Buffer {
    return this.#bytes.subarray(0, this.#length);
  }

  push(chunk: Buffer): ClientHelloState {
    if (this.#state._tag === "Invalid") return this.#state;
    if (this.#length + chunk.length > this.#maxBytes) {
      this.#state = invalid("too-large");
      return this.#state;
    }
    this.#append(chunk);
    if (this.#state._tag === "Incomplete") this.#state = this.#scan();
    return this.#state;
  }

  #append(chunk: Buffer) {
    const needed = this.#length + chunk.length;
    if (needed > this.#bytes.length) {
      const grown = Buffer.allocUnsafe(
        Math.min(this.#maxBytes, Math.max(needed, this.#bytes.length * 2)),
      );
      this.#bytes.copy(grown, 0, 0, this.#length);
      this.#bytes = grown;
    }
    chunk.copy(this.#bytes, this.#length);
    this.#length = needed;
  }

  #scan(): ClientHelloState {
    while (this.#length - this.#recordsEnd >= RECORD_HEADER_BYTES) {
      const header = this.#recordsEnd;
      const type = this.#bytes[header];
      const versionMajor = this.#bytes[header + 1];
      const length = this.#bytes.readUInt16BE(header + 3);
      if (type !== CONTENT_TYPE_HANDSHAKE || versionMajor !== 3)
        return invalid("not-tls-handshake");
      if (length === 0 || length > MAX_PLAINTEXT_RECORD_BYTES) return invalid("bad-record-length");
      const end = header + RECORD_HEADER_BYTES + length;
      if (end > this.#length) return INCOMPLETE;
      this.#handshake.push(this.#bytes.subarray(header + RECORD_HEADER_BYTES, end));
      this.#handshakeLength += length;
      this.#recordsEnd = end;

      if (this.#handshakeLength < HANDSHAKE_HEADER_BYTES) continue;
      const handshake = Buffer.concat(this.#handshake, this.#handshakeLength);
      this.#handshake = [handshake];
      if (handshake[0] !== HANDSHAKE_TYPE_CLIENT_HELLO) return invalid("not-client-hello");
      const bodyLength = handshake.readUIntBE(1, 3);
      if (HANDSHAKE_HEADER_BYTES + bodyLength > this.#maxBytes) return invalid("too-large");
      if (handshake.length < HANDSHAKE_HEADER_BYTES + bodyLength) continue;
      const body = handshake.subarray(HANDSHAKE_HEADER_BYTES, HANDSHAKE_HEADER_BYTES + bodyLength);
      const serverName = readServerName(body);
      if (serverName === undefined) return invalid("malformed-client-hello");
      return { _tag: "Complete", serverName, helloBytes: HANDSHAKE_HEADER_BYTES + bodyLength };
    }
    return INCOMPLETE;
  }
}

/** The SNI host name in lower case, `null` without one, `undefined` when the body is malformed. */
const readServerName = (body: Buffer): string | null | undefined => {
  let offset = 2 + RANDOM_BYTES;
  const skip = (lengthBytes: 1 | 2): boolean => {
    if (offset + lengthBytes > body.length) return false;
    const length = lengthBytes === 1 ? body[offset]! : body.readUInt16BE(offset);
    offset += lengthBytes + length;
    return offset <= body.length;
  };
  if (!skip(1) || !skip(2) || !skip(1)) return undefined;
  if (offset === body.length) return null;
  if (offset + 2 > body.length) return undefined;
  const extensionsEnd = offset + 2 + body.readUInt16BE(offset);
  if (extensionsEnd !== body.length) return undefined;
  offset += 2;
  while (offset + 4 <= extensionsEnd) {
    const type = body.readUInt16BE(offset);
    const length = body.readUInt16BE(offset + 2);
    const start = offset + 4;
    offset = start + length;
    if (offset > extensionsEnd) return undefined;
    if (type === EXTENSION_SERVER_NAME) return readHostName(body.subarray(start, offset));
  }
  return offset === extensionsEnd ? null : undefined;
};

const readHostName = (extension: Buffer): string | null | undefined => {
  if (extension.length < 2 || extension.readUInt16BE(0) !== extension.length - 2) return undefined;
  let offset = 2;
  while (offset + 3 <= extension.length) {
    const type = extension[offset];
    const length = extension.readUInt16BE(offset + 1);
    const start = offset + 3;
    offset = start + length;
    if (offset > extension.length) return undefined;
    if (type !== SERVER_NAME_TYPE_HOST) continue;
    const name = extension.subarray(start, offset).toString("latin1");
    return /^[\x21-\x7e]+$/.test(name) ? name.toLowerCase() : undefined;
  }
  return offset === extension.length ? null : undefined;
};
