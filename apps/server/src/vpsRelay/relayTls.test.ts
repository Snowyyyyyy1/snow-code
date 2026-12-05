// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { relayRouteOf } from "./relayRoute.ts";
import { terminateRelayTls } from "./relayTls.ts";
import { issueSelfSignedCertificate } from "./selfSignedCertificate.ts";
import { ServerHelloKeyExchangeReader } from "./serverHelloKeyExchange.ts";

const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const secureContext = NodeTls.createSecureContext({
  key: privateKey.export({ type: "pkcs8", format: "pem" }),
  cert: issueSelfSignedCertificate({
    privateKey,
    hostName: "mini.relay.example.com",
    notBefore: 1_767_225_600_000, // 2026-01-01
    notAfter: 2_082_758_400_000, // 2036-01-01
  }),
  minVersion: "TLSv1.3",
});

const HELLO_RETRY_REQUEST_RANDOM = Buffer.from(
  "cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c",
  "hex",
);

const groupOfServerHello = (body: Buffer): number | undefined => {
  if (body.length < 38 || body.subarray(2, 34).equals(HELLO_RETRY_REQUEST_RANDOM)) return undefined;
  let offset = 34;
  offset += 1 + body[offset]!;
  offset += 3;
  if (offset + 2 > body.length) return undefined;
  const end = Math.min(body.length, offset + 2 + body.readUInt16BE(offset));
  for (offset += 2; offset + 4 <= end;) {
    const type = body.readUInt16BE(offset);
    const length = body.readUInt16BE(offset + 2);
    if (offset + 4 + length > end) return undefined;
    if (type === 0x0033 && length >= 2) return body.readUInt16BE(offset + 4);
    offset += 4 + length;
  }
  return undefined;
};

const negotiatedGroup = (bytes: Buffer): number | undefined => {
  let handshake = Buffer.alloc(0);
  for (let offset = 0; offset + 5 <= bytes.length;) {
    const type = bytes[offset]!;
    const length = bytes.readUInt16BE(offset + 3);
    if (offset + 5 + length > bytes.length) return undefined;
    const fragment = bytes.subarray(offset + 5, offset + 5 + length);
    offset += 5 + length;
    if (type === 20) continue;
    if (type !== 22) return undefined;
    handshake = Buffer.concat([handshake, fragment]);
    while (handshake.length >= 4) {
      const messageLength = handshake.readUIntBE(1, 3);
      if (handshake.length < 4 + messageLength) break;
      const messageType = handshake[0]!;
      const body = handshake.subarray(4, 4 + messageLength);
      handshake = handshake.subarray(4 + messageLength);
      if (messageType !== 2) continue;
      const group = groupOfServerHello(body);
      if (group !== undefined) return group;
    }
  }
  return undefined;
};

const X25519 = 0x001d;
const X25519_MLKEM768 = 0x11ec;

interface Outcome {
  readonly recorded: string | undefined;
  readonly negotiatedGroup: number | undefined;
  readonly serverBytes: Buffer;
  readonly clientError: string | undefined;
}

/** One client handshake against a relay-terminated TLS socket on a loopback TCP pair. */
const handshake = (options: NodeTls.ConnectionOptions) =>
  Effect.callback<Outcome>((resume) => {
    let terminated: NodeTls.TLSSocket | undefined;
    const written: Array<Buffer> = [];
    const listener = NodeNet.createServer((raw) => {
      const write = raw.write.bind(raw);
      raw.write = ((chunk: Buffer, ...rest: Array<never>) => {
        written.push(Buffer.from(chunk));
        return write(chunk, ...rest);
      }) as typeof raw.write;
      terminated = terminateRelayTls({
        raw,
        initial: new Uint8Array(),
        secureContext,
        clientAddress: "8.8.8.8",
      });
      terminated.on("error", () => {});
    });
    listener.listen(0, "127.0.0.1", () => {
      const { port } = listener.address() as NodeNet.AddressInfo;
      const client = NodeTls.connect({
        host: "127.0.0.1",
        port,
        servername: "mini.relay.example.com",
        rejectUnauthorized: false,
        ...options,
      });
      const finish = (clientError: string | undefined) => {
        const serverBytes = Buffer.concat(written);
        resume(
          Effect.succeed({
            recorded: relayRouteOf(terminated)?.keyExchange,
            negotiatedGroup: clientError === undefined ? negotiatedGroup(serverBytes) : undefined,
            serverBytes,
            clientError,
          }),
        );
        client.destroy();
        terminated?.destroy();
        listener.close();
      };
      client.on("secureConnect", () => finish(undefined));
      client.on("error", (error: NodeJS.ErrnoException) => finish(error.code ?? error.message));
    });
  });

describe("terminateRelayTls", () => {
  it.effect("records whether the key exchange the host chose is post-quantum", () =>
    Effect.gen(function* () {
      const hybrid = yield* handshake({ ecdhCurve: "X25519MLKEM768:X25519" });
      expect([hybrid.recorded, hybrid.negotiatedGroup]).toEqual(["post-quantum", X25519_MLKEM768]);
      const classical = yield* handshake({ ecdhCurve: "X25519" });
      expect([classical.recorded, classical.negotiatedGroup]).toEqual(["classical", X25519]);
      // The client sends an X25519 share first, so the host asks again for the hybrid group.
      const retried = yield* handshake({ ecdhCurve: "X25519:X25519MLKEM768" });
      expect([retried.recorded, retried.negotiatedGroup]).toEqual([
        "post-quantum",
        X25519_MLKEM768,
      ]);

      const reader = new ServerHelloKeyExchangeReader();
      const byByte = [...retried.serverBytes].map((byte) => reader.push(Uint8Array.of(byte)));
      expect(byByte.filter((value) => value !== undefined)).toEqual(["post-quantum"]);
    }),
  );

  it.effect("rejects a client that only speaks TLS 1.2", () =>
    Effect.gen(function* () {
      const outcome = yield* handshake({ maxVersion: "TLSv1.2" });
      expect(outcome.clientError).toMatch(/PROTOCOL_VERSION|UNSUPPORTED_PROTOCOL/);
      expect(outcome.negotiatedGroup).toBeUndefined();
    }),
  );
});

describe("issueSelfSignedCertificate", () => {
  // About one random serial in 512 starts with a 0x00 byte DER must drop, and OpenSSL rejects the
  // padded INTEGER ("illegal padding"), failing relay startup. 5000 issues all but guarantee one.
  it("encodes every random serial as a minimal DER INTEGER", () => {
    const rejected: Array<string> = [];
    for (let issue = 0; issue < 5000; issue++) {
      const pem = issueSelfSignedCertificate({
        privateKey,
        hostName: "mini.relay.example.com",
        notBefore: 1_767_225_600_000,
        notAfter: 2_082_758_400_000,
      });
      try {
        expect(new NodeCrypto.X509Certificate(pem).serialNumber).not.toMatch(/^00/);
      } catch (error) {
        rejected.push(String(error));
      }
    }
    expect(rejected.slice(0, 3)).toEqual([]);
  });
});
