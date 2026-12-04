// @effect-diagnostics nodeBuiltinImport:off - the TLS key and certificate are node:crypto objects.
import * as NodeCrypto from "node:crypto";

import type { HostKeyPin } from "@t3tools/contracts";
import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { issueSelfSignedCertificate } from "./selfSignedCertificate.ts";

export class VpsRelayHostKeyError extends Schema.TaggedError<VpsRelayHostKeyError>()(
  "VpsRelayHostKeyError",
  {
    operation: Schema.Literals(["read", "write"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not ${this.operation} the relay host key file ${this.path}.`;
  }
}

/** This host's TLS identity on the relay route. The key is the identity; the certificate is not. */
export interface HostIdentity {
  readonly privateKeyPem: string;
  readonly certificatePem: string;
  readonly pin: HostKeyPin;
}

const KEY_FILE = "host-key.pem";
const CERTIFICATE_FILE = "host-cert.pem";
const OWNER_ONLY = 0o600;
const DAY_MS = 86_400_000;
const CERTIFICATE_LIFETIME_DAYS = 3650;
const REISSUE_BEFORE_EXPIRY_DAYS = 30;

const parseCertificate = (pem: string) => {
  try {
    return new NodeCrypto.X509Certificate(pem);
  } catch {
    return undefined;
  }
};

/**
 * The host's long-lived P-256 key and a self-signed certificate for `hostName`, both readable only
 * by the server's OS user. The key is made once and never replaced here, so the pin paired apps
 * hold stays valid across restarts. A missing, foreign, renamed, or expiring certificate is
 * issued again for the same key.
 */
export const loadHostIdentity = Effect.fn("VpsRelay.loadHostIdentity")(function* (
  directory: string,
  hostName: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const keyPath = path.join(directory, KEY_FILE);
  const certificatePath = path.join(directory, CERTIFICATE_FILE);
  const fail = (operation: "read" | "write", file: string) => (cause: unknown) =>
    new VpsRelayHostKeyError({ operation, path: file, cause });
  const writeOwnerOnly = (file: string, contents: string) =>
    fs
      .writeFileString(file, contents, { mode: OWNER_ONLY })
      .pipe(Effect.andThen(fs.chmod(file, OWNER_ONLY)), Effect.mapError(fail("write", file)));
  const readIfPresent = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map((contents): string | undefined => contents),
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
      }),
      Effect.mapError(fail("read", file)),
    );

  yield* fs
    .makeDirectory(directory, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(fail("write", directory)));

  const createKey = Effect.gen(function* () {
    const staging = yield* fs
      .makeTempDirectoryScoped({ directory })
      .pipe(Effect.mapError(fail("write", directory)));
    const stagedKey = path.join(staging, KEY_FILE);
    const pem = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    yield* writeOwnerOnly(stagedKey, pem);
    yield* fs.link(stagedKey, keyPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
      Effect.mapError(fail("write", keyPath)),
    );
    return yield* fs.readFileString(keyPath).pipe(Effect.mapError(fail("read", keyPath)));
  }).pipe(Effect.scoped);
  const privateKeyPem = (yield* readIfPresent(keyPath)) ?? (yield* createKey);
  yield* fs.chmod(keyPath, OWNER_ONLY).pipe(Effect.mapError(fail("write", keyPath)));
  const privateKey = yield* Effect.try({
    try: () => {
      const key = NodeCrypto.createPrivateKey(privateKeyPem);
      if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
        throw new Error("The relay host key must be a P-256 private key.");
      }
      return key;
    },
    catch: fail("read", keyPath),
  });
  const spkiDer = NodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" });

  const now = yield* Clock.currentTimeMillis;
  const saved = yield* readIfPresent(certificatePath);
  const savedCertificate = saved === undefined ? undefined : parseCertificate(saved);
  const reusable =
    saved !== undefined &&
    savedCertificate !== undefined &&
    savedCertificate.subjectAltName === `DNS:${hostName}` &&
    savedCertificate.validFromDate.getTime() <= now &&
    savedCertificate.verify(savedCertificate.publicKey) &&
    savedCertificate.publicKey.export({ type: "spki", format: "der" }).equals(spkiDer) &&
    savedCertificate.validToDate.getTime() - now > REISSUE_BEFORE_EXPIRY_DAYS * DAY_MS;
  const certificatePem = reusable
    ? saved
    : issueSelfSignedCertificate({
        privateKey,
        hostName,
        notBefore: now - DAY_MS,
        notAfter: now + CERTIFICATE_LIFETIME_DAYS * DAY_MS,
      });
  if (!reusable) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const staging = yield* fs
          .makeTempDirectoryScoped({ directory })
          .pipe(Effect.mapError(fail("write", directory)));
        const stagedCertificate = path.join(staging, CERTIFICATE_FILE);
        yield* writeOwnerOnly(stagedCertificate, certificatePem);
        yield* fs
          .rename(stagedCertificate, certificatePath)
          .pipe(Effect.mapError(fail("write", certificatePath)));
      }),
    );
  }

  return {
    privateKeyPem,
    certificatePem,
    pin: hostKeyPinFromSpkiDer(new Uint8Array(spkiDer)),
  } satisfies HostIdentity;
});
