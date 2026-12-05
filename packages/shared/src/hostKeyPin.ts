import { sha256 } from "@noble/hashes/sha2";
import { HOST_KEY_PIN_PREFIX, HostKeyPin } from "@t3tools/contracts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";

const decodeHostKeyPin = Schema.decodeSync(HostKeyPin);

/** The pin for a host key, from its certificate's DER SubjectPublicKeyInfo. */
export const hostKeyPinFromSpkiDer = (spkiDer: Uint8Array): HostKeyPin =>
  decodeHostKeyPin(HOST_KEY_PIN_PREFIX + Base64Url.encode(sha256(spkiDer)));
