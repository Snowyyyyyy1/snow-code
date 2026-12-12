// oxlint-disable effecttsgo/node-builtin-import -- the expected pin is computed independently with node:crypto.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import { hostKeyPinFromSpkiDer } from "./hostKeyPin.ts";

describe("hostKeyPinFromSpkiDer", () => {
  it("matches SHA-256 over the DER SubjectPublicKeyInfo, as Swift, Kotlin and Node compute it", () => {
    const { publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const spki = publicKey.export({ type: "spki", format: "der" });
    const expected = NodeCrypto.createHash("sha256").update(spki).digest("base64url");

    expect(hostKeyPinFromSpkiDer(spki)).toBe(`sha256/${expected}`);
  });

  it("gives different keys different pins", () => {
    const pin = () =>
      hostKeyPinFromSpkiDer(
        NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({
          type: "spki",
          format: "der",
        }),
      );

    expect(pin()).not.toBe(pin());
  });
});
