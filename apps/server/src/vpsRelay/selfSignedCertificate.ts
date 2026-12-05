// @effect-diagnostics nodeBuiltinImport:off - signs a certificate with a node:crypto key object.
import * as NodeCrypto from "node:crypto";

import * as DateTime from "effect/DateTime";

/**
 * A minimal DER encoder for one shape: a self-signed X.509 v3 certificate for an ECDSA P-256 key
 * with the host name as both common name and only SAN. Apps pin the key, not the chain, so
 * nothing else is needed, and Node has no API that issues certificates.
 */

const tlv = (tag: number, body: Uint8Array): Uint8Array => {
  const length =
    body.length < 0x80
      ? [body.length]
      : body.length < 0x100
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};

const sequence = (...items: ReadonlyArray<Uint8Array>) => tlv(0x30, Buffer.concat(items));

const oid = (dotted: string): Uint8Array => {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const groups = [arc & 0x7f];
    for (let value = arc >> 7; value > 0; value >>= 7) groups.unshift((value & 0x7f) | 0x80);
    bytes.push(...groups);
  }
  return tlv(0x06, Buffer.from(bytes));
};

// DER wants the minimal two's-complement form: OpenSSL rejects a leading 0x00 the next byte does
// not need ("illegal padding"), and a random serial starts with one about once in 512 issues.
const positiveInteger = (bytes: Uint8Array): Uint8Array => {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const minimal = bytes.subarray(start);
  return tlv(0x02, (minimal[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), minimal]) : minimal);
};

const utcTime = (epochMillis: number): Uint8Array =>
  tlv(
    0x17,
    Buffer.from(
      DateTime.formatIso(DateTime.makeUnsafe(epochMillis))
        .replace(/[-:T]/g, "")
        .replace(/\.\d{3}Z$/, "Z")
        .slice(2),
      "ascii",
    ),
  );

const commonName = (name: string) =>
  sequence(tlv(0x31, sequence(oid("2.5.4.3"), tlv(0x0c, Buffer.from(name, "utf8")))));

const ECDSA_WITH_SHA256 = sequence(oid("1.2.840.10045.4.3.2"));

export const issueSelfSignedCertificate = (input: {
  readonly privateKey: NodeCrypto.KeyObject;
  readonly hostName: string;
  /** Epoch milliseconds; UTCTime holds years up to 2049. */
  readonly notBefore: number;
  readonly notAfter: number;
}): string => {
  const subject = commonName(input.hostName);
  const subjectAltName = sequence(
    oid("2.5.29.17"),
    tlv(0x04, sequence(tlv(0x82, Buffer.from(input.hostName, "ascii")))),
  );
  const tbs = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    positiveInteger(NodeCrypto.randomBytes(16)),
    ECDSA_WITH_SHA256,
    subject,
    sequence(utcTime(input.notBefore), utcTime(input.notAfter)),
    subject,
    NodeCrypto.createPublicKey(input.privateKey).export({ type: "spki", format: "der" }),
    tlv(0xa3, sequence(subjectAltName)),
  );
  const signature = NodeCrypto.sign("sha256", tbs, input.privateKey);
  const der = sequence(
    tbs,
    ECDSA_WITH_SHA256,
    tlv(0x03, Buffer.concat([Buffer.from([0]), signature])),
  );
  const base64 = Buffer.from(der).toString("base64").replace(/.{64}/g, "$&\n");
  return `-----BEGIN CERTIFICATE-----\n${base64.trimEnd()}\n-----END CERTIFICATE-----\n`;
};
