// @effect-diagnostics nodeBuiltinImport:off -- Read and hash TLS certificate fixtures.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import * as HostKeyPins from "./HostKeyPins.ts";
import { hostKeyPinOfCertificate } from "./pinnedTls.ts";

const fixture = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const hostCert = fixture("pinned-host-cert.pem");
const otherCert = fixture("other-host-cert.pem");
const hostPin = hostKeyPinOfCertificate(new NodeCrypto.X509Certificate(hostCert));
const otherPin = hostKeyPinOfCertificate(new NodeCrypto.X509Certificate(otherCert));

describe("HostKeyPins", () => {
  it("defaults to Chromium for unpinned hosts and refuses mismatches for pinned hosts", () => {
    const pins = HostKeyPins.make();
    assert.strictEqual(pins.verify("other.example", otherCert).result, -3);
    assert.strictEqual(pins.trust("https://relay.example", hostPin), "trusted");
    assert.deepStrictEqual(pins.verify("relay.example", hostCert), { result: 0, mismatches: [] });
    assert.deepStrictEqual(pins.verify("RELAY.example", otherCert), {
      result: -2,
      mismatches: [
        { origin: "https://relay.example", hostKeyPin: hostPin, presentedKeyPin: otherPin },
      ],
    });
    assert.deepStrictEqual(pins.verify("relay.example", otherCert), { result: -2, mismatches: [] });
    assert.strictEqual(pins.trust("https://relay.example", hostPin), "mismatch");
  });

  it("applies a replacement pin only in a fresh run", () => {
    const origin = "https://relay.example";
    const pins = HostKeyPins.make();
    assert.strictEqual(pins.trust(origin, hostPin), "trusted");
    assert.strictEqual(pins.trust(origin, otherPin), "restart-required");
    assert.strictEqual(pins.verify("relay.example", hostCert).result, 0);
    assert.strictEqual(pins.trust(origin, otherPin), "restart-required");

    const restarted = HostKeyPins.make();
    assert.strictEqual(restarted.trust(origin, otherPin), "trusted");
    assert.strictEqual(restarted.verify("relay.example", otherCert).result, 0);
    assert.strictEqual(restarted.verify("relay.example", hostCert).result, -2);
  });

  it("requires a restart to pin a hostname with a cached Chromium default decision", () => {
    const pins = HostKeyPins.make();
    assert.strictEqual(pins.verify("relay.example", hostCert).result, -3);
    assert.strictEqual(pins.trust("https://relay.example", hostPin), "restart-required");
  });

  it("uses one pin per hostname across Chromium and Node", () => {
    const pins = HostKeyPins.make();
    assert.strictEqual(pins.trust("https://relay.example:8443", hostPin), "trusted");
    assert.strictEqual(pins.trust("https://relay.example", otherPin), "hostname-conflict");
    assert.strictEqual(pins.trust("https://relay.example", hostPin), "trusted");
    assert.strictEqual(pins.trust("https://[::1]:9443", hostPin), "trusted");
    assert.strictEqual(pins.verify("::1", hostCert).result, 0);
    assert.strictEqual(Option.getOrThrow(pins.pinFor("https://relay.example:9999")), hostPin);
    assert.deepStrictEqual(pins.verify("relay.example", "invalid certificate").mismatches, [
      { origin: "https://relay.example:8443", hostKeyPin: hostPin, presentedKeyPin: null },
      { origin: "https://relay.example", hostKeyPin: hostPin, presentedKeyPin: null },
    ]);
  });
});
