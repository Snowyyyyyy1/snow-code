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

interface Outcome {
  readonly recorded: string | undefined;
  readonly negotiated: string | undefined;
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
        const key = clientError === undefined ? client.getEphemeralKeyInfo() : null;
        resume(
          Effect.succeed({
            recorded: relayRouteOf(terminated)?.keyExchange,
            negotiated: key !== null && "name" in key ? String(key.name) : undefined,
            serverBytes: Buffer.concat(written),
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
      expect([hybrid.recorded, hybrid.negotiated]).toEqual(["post-quantum", "X25519MLKEM768"]);
      const classical = yield* handshake({ ecdhCurve: "X25519" });
      expect([classical.recorded, classical.negotiated]).toEqual(["classical", "X25519"]);
      // The client sends an X25519 share first, so the host asks again for the hybrid group.
      const retried = yield* handshake({ ecdhCurve: "X25519:X25519MLKEM768" });
      expect([retried.recorded, retried.negotiated]).toEqual(["post-quantum", "X25519MLKEM768"]);

      const reader = new ServerHelloKeyExchangeReader();
      const byByte = [...retried.serverBytes].map((byte) => reader.push(Uint8Array.of(byte)));
      expect(byByte.filter((value) => value !== undefined)).toEqual(["post-quantum"]);
    }),
  );

  it.effect("rejects a client that only speaks TLS 1.2", () =>
    Effect.gen(function* () {
      const outcome = yield* handshake({ maxVersion: "TLSv1.2" });
      expect(outcome.clientError).toMatch(/PROTOCOL_VERSION|UNSUPPORTED_PROTOCOL/);
      expect(outcome.negotiated).toBeUndefined();
    }),
  );
});
