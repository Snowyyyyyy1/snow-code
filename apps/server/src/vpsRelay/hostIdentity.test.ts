// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { loadHostIdentity } from "./hostIdentity.ts";

describe("loadHostIdentity", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("keeps the key and pin across restarts and a new host name", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(yield* fs.makeTempDirectoryScoped(), "vps-relay");

        const [first, concurrent] = yield* Effect.all(
          [
            loadHostIdentity(directory, "mini.relay.example.com"),
            loadHostIdentity(directory, "mini.relay.example.com"),
          ],
          { concurrency: "unbounded" },
        );
        expect(concurrent.pin).toBe(first.pin);
        const restarted = yield* loadHostIdentity(directory, "mini.relay.example.com");
        const renamed = yield* loadHostIdentity(directory, "studio.relay.example.com");

        expect(restarted.pin).toBe(first.pin);
        expect(restarted.privateKeyPem).toBe(first.privateKeyPem);
        expect(renamed.privateKeyPem).toBe(first.privateKeyPem);
        expect(renamed.pin).toBe(first.pin);
        const certificate = new NodeCrypto.X509Certificate(renamed.certificatePem);
        expect(certificate.subjectAltName).toBe("DNS:studio.relay.example.com");
        expect(certificate.verify(certificate.publicKey)).toBe(true);
        expect(certificate.publicKey.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
        for (const file of ["host-key.pem", "host-cert.pem"]) {
          expect(NodeFS.statSync(path.join(directory, file)).mode & 0o777).toBe(0o600);
        }
      }).pipe(Effect.scoped),
    );

    it.effect("issues a certificate again for a key whose certificate is foreign", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const first = yield* loadHostIdentity(directory, "mini.relay.example.com");
        const other = yield* loadHostIdentity(
          yield* fs.makeTempDirectoryScoped(),
          "mini.relay.example.com",
        );
        yield* fs.writeFileString(path.join(directory, "host-cert.pem"), other.certificatePem);

        const loaded = yield* loadHostIdentity(directory, "mini.relay.example.com");
        expect(loaded.pin).toBe(first.pin);
        expect(loaded.certificatePem).not.toBe(other.certificatePem);
      }).pipe(Effect.scoped),
    );
  });
});
