// @effect-diagnostics nodeBuiltinImport:off -- Real TLS servers and certificate fixtures, read from disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";

import * as HostKeyPins from "./HostKeyPins.ts";
import { hostKeyPinOfCertificate } from "./pinnedTls.ts";

const fixture = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const hostCert = fixture("pinned-host-cert.pem");
const otherCert = fixture("other-host-cert.pem");
const hostPin = hostKeyPinOfCertificate(new NodeCrypto.X509Certificate(hostCert));
const otherPin = hostKeyPinOfCertificate(new NodeCrypto.X509Certificate(otherCert));

describe("HostKeyPins", () => {
  it("decides only pinned hostnames, by key", () => {
    const pins = HostKeyPins.make();
    assert.strictEqual(pins.verify("relay.example", hostCert).result, -3);
    pins.trust("https://relay.example", hostPin);
    assert.deepStrictEqual(pins.verify("relay.example", hostCert), { result: 0, mismatches: [] });
    assert.deepStrictEqual(pins.verify("RELAY.example", otherCert), {
      result: -2,
      mismatches: [
        { origin: "https://relay.example", hostKeyPin: hostPin, presentedKeyPin: otherPin },
      ],
    });
    assert.strictEqual(pins.verify("other.example", otherCert).result, -3);
    // A certificate that cannot be read never matches.
    assert.deepStrictEqual(pins.verify("relay.example", "not a certificate").mismatches, [
      { origin: "https://relay.example", hostKeyPin: hostPin, presentedKeyPin: null },
    ]);
  });

  it("replaces an origin's pin and reports whether it changed", () => {
    const pins = HostKeyPins.make();
    assert.isTrue(pins.trust("https://relay.example", hostPin));
    assert.isFalse(pins.trust("https://relay.example", hostPin));
    assert.isTrue(pins.trust("https://relay.example", otherPin));
    assert.strictEqual(pins.verify("relay.example", hostCert).result, -2);
    assert.strictEqual(pins.verify("relay.example", otherCert).result, 0);
  });

  it("pins every port of a hostname, since Chromium verifies per hostname", () => {
    const pins = HostKeyPins.make();
    pins.trust("https://relay.example:8443", hostPin);
    pins.trust("https://[::1]:9443", hostPin);
    assert.strictEqual(pins.verify("relay.example", otherCert).result, -2);
    assert.strictEqual(pins.verify("::1", hostCert).result, 0);
    pins.trust("https://relay.example", otherPin);
    assert.strictEqual(pins.verify("relay.example", hostCert).result, 0);
    assert.strictEqual(pins.verify("relay.example", otherCert).result, 0);
    assert.strictEqual(pins.pinFor("https://relay.example:8443")._tag, "Some");
    assert.strictEqual(pins.pinFor("https://relay.example:9999")._tag, "None");
  });
});
