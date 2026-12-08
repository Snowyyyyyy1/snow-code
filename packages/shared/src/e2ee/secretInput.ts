// A secret-input handoff card carries an ephemeral X25519 public key. The client encrypts its
// answer to that key; only the requesting server's in-memory private key opens it, so the wire
// payload is ciphertext end to end and the plaintext never enters the transcript.
import {
  E2EE_AES_KEY_BYTES,
  E2EE_NONCE_BYTES,
  E2eeError,
  fromBase64Url,
  toBase64Url,
  utf8ToBytes,
} from "./protocol.ts";
import {
  generateX25519KeyPair,
  hkdfSha256,
  randomBytes,
  webCryptoAead,
  x25519SharedSecret,
  type E2eeAead,
  type X25519KeyPair,
} from "./crypto.ts";

export const SECRET_INPUT_HANDOFF_SCHEME = "x25519-aesgcm" as const;
const KEY_INFO = "t3/secret-input/v1";
const aad = (turnItemId: string) => utf8ToBytes(`${KEY_INFO}:${turnItemId}`);

export const generateSecretInputKeyPair = generateX25519KeyPair;
export type SecretInputKeyPair = X25519KeyPair;

export interface SecretInputCiphertext {
  /** Sender's ephemeral X25519 public key, base64url. */
  readonly ephemeralPublicKey: string;
  /** AES-GCM nonce, base64url. */
  readonly nonce: string;
  /** Ciphertext and tag, base64url. */
  readonly ciphertext: string;
}

const deriveKey = (privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array<ArrayBuffer> =>
  new Uint8Array(
    hkdfSha256(
      x25519SharedSecret(privateKey, publicKey),
      new Uint8Array(32),
      KEY_INFO,
      E2EE_AES_KEY_BYTES,
    ),
  ) as Uint8Array<ArrayBuffer>;

/**
 * Client side: encrypt `plaintext` (the JSON-encoded answer values) to the card's public key,
 * bound to `turnItemId` so a ciphertext cannot be replayed onto another card.
 */
export const encryptSecretInput = async (
  publicKeyBase64Url: string,
  turnItemId: string,
  plaintext: Uint8Array,
  aead: E2eeAead = webCryptoAead,
): Promise<SecretInputCiphertext> => {
  const ephemeral = generateX25519KeyPair();
  const key = deriveKey(ephemeral.privateKey, fromBase64Url(publicKeyBase64Url));
  const nonce = randomBytes(E2EE_NONCE_BYTES);
  const ciphertext = await aead.seal(key, nonce, plaintext, aad(turnItemId));
  key.fill(0);
  return {
    ephemeralPublicKey: toBase64Url(ephemeral.publicKey),
    nonce: toBase64Url(nonce),
    ciphertext: toBase64Url(ciphertext),
  };
};

/**
 * Server side: open an answer ciphertext with the request's private key. Throws `E2eeError`
 * (`auth_failed`) when the tag does not verify, so callers can map it to a typed failure.
 */
export const decryptSecretInput = async (
  privateKey: Uint8Array,
  turnItemId: string,
  input: SecretInputCiphertext,
  aead: E2eeAead = webCryptoAead,
): Promise<Uint8Array> => {
  const ephemeralPublicKey = fromBase64Url(input.ephemeralPublicKey);
  const nonce = fromBase64Url(input.nonce);
  const ciphertext = fromBase64Url(input.ciphertext);
  if (nonce.byteLength !== E2EE_NONCE_BYTES) {
    throw new E2eeError("invalid_format", "Invalid secret input nonce.");
  }
  const key = deriveKey(privateKey, ephemeralPublicKey);
  try {
    return await aead.open(key, nonce, ciphertext, aad(turnItemId));
  } finally {
    key.fill(0);
  }
};
