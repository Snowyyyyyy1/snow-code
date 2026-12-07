// @effect-diagnostics nodeBuiltinImport:off -- Read and hash TLS certificate fixtures.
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
const origin = "https://relay.example";

describe("HostKeyPins", () => {
  it("leaves unpinned hosts to Chromium and refuses another key for a pinned host", () => {
    const pins = HostKeyPins.make();
    assert.strictEqual(pins.verify("other.example", otherCert).result, -3);
    assert.strictEqual(pins.trust(origin, hostPin), "trusted");
    assert.deepStrictEqual(pins.verify("relay.example", hostCert), { result: 0, mismatches: [] });
    assert.deepStrictEqual(pins.verify("RELAY.example", otherCert), {
      result: -2,
      mismatches: [{ origin, hostKeyPin: hostPin, presentedKeyPin: otherPin }],
    });
    assert.deepStrictEqual(pins.verify("relay.example", otherCert), { result: -2, mismatches: [] });
    assert.strictEqual(pins.trust(origin, hostPin), "mismatch");
  });

  it("checks a refused host's key again after its refusal is forgotten", () => {
    const pins = HostKeyPins.make();
    assert.strictEqual(pins.trust(origin, hostPin), "trusted");
    assert.strictEqual(pins.verify("relay.example", otherCert).mismatches.length, 1);
    assert.strictEqual(pins.trust(origin, hostPin), "mismatch");

    // A network change or a retry: the next connection checks again.
    assert.strictEqual(pins.forgetRefusals(), 1);
    assert.strictEqual(pins.forgetRefusals(), 0);
    assert.strictEqual(pins.trust(origin, hostPin), "trusted");
    // The right key is accepted; another key is still refused, and reported again.
    assert.strictEqual(pins.verify("relay.example", hostCert).result, 0);
    assert.deepStrictEqual(pins.verify("relay.example", otherCert), {
      result: -2,
      mismatches: [{ origin, hostKeyPin: hostPin, presentedKeyPin: otherPin }],
    });
    assert.strictEqual(pins.trust(origin, hostPin), "mismatch");
  });

  it("revokes a replaced pin even while the first handshake could still be starting", () => {
    const pins = HostKeyPins.make();
    assert.strictEqual(pins.trust(origin, hostPin), "trusted");
    assert.strictEqual(pins.trust(origin, otherPin), "restart-required");
    assert.strictEqual(pins.verify("relay.example", hostCert).result, -2);
    assert.strictEqual(pins.verify("relay.example", otherCert).result, -2);
  });

  it("revokes a pin that changed after Chromium decided the hostname, until restart", () => {
    const pins = HostKeyPins.make();
    assert.strictEqual(pins.trust(origin, hostPin), "trusted");
    assert.strictEqual(pins.verify("relay.example", hostCert).result, 0);

    assert.strictEqual(pins.trust(origin, otherPin), "restart-required");
    assert.deepStrictEqual(pins.lookup(origin), { state: "revoked" });
    assert.strictEqual(pins.verify("relay.example", hostCert).result, -2);
    assert.strictEqual(pins.verify("relay.example", otherCert).result, -2);
    assert.strictEqual(pins.trust(origin, hostPin), "restart-required");

    const restarted = HostKeyPins.make();
    assert.strictEqual(restarted.trust(origin, otherPin), "trusted");
    assert.strictEqual(restarted.verify("relay.example", otherCert).result, 0);
    assert.strictEqual(restarted.verify("relay.example", hostCert).result, -2);
  });

  it("requires a restart to pin a hostname that Chromium decided without a pin", () => {
    const pins = HostKeyPins.make();
    assert.strictEqual(pins.verify("relay.example", hostCert).result, -3);
    assert.strictEqual(pins.trust(origin, hostPin), "restart-required");
    assert.deepStrictEqual(pins.lookup(origin), { state: "revoked" });
  });

  it("refuses a second origin that would share the hostname with another key", () => {
    const pins = HostKeyPins.make();
    assert.strictEqual(pins.trust("https://relay.example:8443", hostPin), "trusted");
    assert.strictEqual(pins.trust("https://relay.example", otherPin), "hostname-conflict");
    assert.strictEqual(pins.trust("https://relay.example", hostPin), "trusted");
    assert.strictEqual(pins.trust("https://[::1]:9443", hostPin), "trusted");
    assert.deepStrictEqual(pins.lookup("https://relay.example:9999"), {
      state: "pinned",
      pin: hostPin,
    });
    assert.strictEqual(pins.verify("::1", hostCert).result, 0);
  });

  it("reports one mismatch per refused key and hostname", () => {
    const pins = HostKeyPins.make();
    pins.trust(origin, hostPin);
    assert.strictEqual(pins.verify("relay.example", otherCert).mismatches.length, 1);
    assert.deepStrictEqual(pins.verify("relay.example", otherCert).mismatches, []);
    assert.deepStrictEqual(pins.recordMismatch(origin, hostPin, otherPin), []);
  });
});
