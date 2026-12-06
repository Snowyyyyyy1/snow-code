// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { admitPinnedLanClient, listenPinnedLan } from "./pinnedLan.ts";
import { issueSelfSignedCertificate } from "./selfSignedCertificate.ts";

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
});
const pin = hostKeyPinFromSpkiDer(
  new Uint8Array(publicKey.export({ type: "spki", format: "der" })),
);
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

// A pinned client checks only the key; the certificate names the relay host, not the address.
const getPinned = (port: number) =>
  Effect.callback<{ readonly body: string; readonly presented: string }, Error>((resume) => {
    const request = NodeHttps.get(
      {
        host: "127.0.0.1",
        port,
        path: "/",
        rejectUnauthorized: false,
      },
      (response) => {
        const socket = response.socket as NodeTls.TLSSocket;
        const presented = hostKeyPinFromSpkiDer(
          new Uint8Array(
            socket.getPeerX509Certificate()!.publicKey.export({ type: "spki", format: "der" }),
          ),
        );
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () => resume(Effect.succeed({ body, presented })));
      },
    );
    request.on("error", (error) => resume(Effect.fail(error)));
  });

describe("listenPinnedLan", () => {
  it.live("serves the app's HTTP server over TLS with the relay's key", () =>
    Effect.gen(function* () {
      const server = NodeHttp.createServer((_request, response) => {
        response.end("same server");
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
      const listener = yield* listenPinnedLan({
        host: "127.0.0.1",
        preferredPort: 0,
        secureContext,
        onClient: (socket) => server.emit("connection", socket),
      });

      const answer = yield* getPinned(listener.port);

      expect(answer).toEqual({ body: "same server", presented: pin });
    }).pipe(Effect.scoped),
  );

  it.live("takes another port when the preferred one is held", () =>
    Effect.gen(function* () {
      const first = yield* listenPinnedLan({
        host: "127.0.0.1",
        preferredPort: 0,
        secureContext,
        onClient: (socket) => socket.destroy(),
      });
      const second = yield* listenPinnedLan({
        host: "127.0.0.1",
        preferredPort: first.port,
        secureContext,
        onClient: (socket) => socket.destroy(),
      });

      expect(second.port).not.toBe(first.port);
      expect(second.port).toBeGreaterThan(0);
    }).pipe(Effect.scoped),
  );

  it("closes a peer outside the private network before any TLS", () => {
    const admitted: Array<NodeTls.TLSSocket> = [];
    // Node reports no addresses for an unconnected socket, which no private network vouches for.
    const raw = new NodeNet.Socket();
    admitPinnedLanClient(raw, { secureContext, onClient: (socket) => admitted.push(socket) });

    expect(raw.destroyed).toBe(true);
    expect(admitted).toEqual([]);
  });
});
