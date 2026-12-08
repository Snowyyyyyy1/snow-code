import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { hmac } from "@noble/hashes/hmac";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2";
import { ml_kem768 } from "@noble/post-quantum/ml-kem";

import {
  E2EE_AES_KEY_BYTES,
  E2EE_MLKEM768_CIPHERTEXT_BYTES,
  E2EE_MLKEM768_PUBLIC_KEY_BYTES,
  E2EE_MLKEM768_SECRET_KEY_BYTES,
  E2EE_NONCE_BYTES,
  E2EE_TAG_BYTES,
  E2eeError,
  type E2eeDirection,
  encodeUint32BE,
  encodeUint64BE,
  utf8ToBytes,
} from "./protocol.ts";

export interface E2eeAead {
  readonly seal: (
    key: Uint8Array,
    nonce: Uint8Array,
    plaintext: Uint8Array,
    aad: Uint8Array,
  ) => Promise<Uint8Array>;
  readonly open: (
    key: Uint8Array,
    nonce: Uint8Array,
    ciphertextAndTag: Uint8Array,
    aad: Uint8Array,
  ) => Promise<Uint8Array>;
}

const toBufferSource = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

const assertKeyAndNonce = (key: Uint8Array, nonce: Uint8Array): void => {
  if (key.byteLength !== E2EE_AES_KEY_BYTES) {
    throw new E2eeError("invalid_format", `Expected ${E2EE_AES_KEY_BYTES}-byte AES key.`);
  }
  if (nonce.byteLength !== E2EE_NONCE_BYTES) {
    throw new E2eeError("invalid_format", `Expected ${E2EE_NONCE_BYTES}-byte GCM nonce.`);
  }
};

export const webCryptoAead: E2eeAead = {
  async seal(key, nonce, plaintext, aad) {
    assertKeyAndNonce(key, nonce);
    const cryptoKey = await globalThis.crypto.subtle.importKey(
      "raw",
      toBufferSource(key),
      { name: "AES-GCM" },
      false,
      ["encrypt"],
    );
    const encrypted = await globalThis.crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: toBufferSource(nonce),
        additionalData: toBufferSource(aad),
        tagLength: E2EE_TAG_BYTES * 8,
      },
      cryptoKey,
      toBufferSource(plaintext),
    );
    return new Uint8Array(encrypted);
  },

  async open(key, nonce, ciphertextAndTag, aad) {
    assertKeyAndNonce(key, nonce);
    if (ciphertextAndTag.byteLength < E2EE_TAG_BYTES) {
      throw new E2eeError("invalid_format", "Ciphertext shorter than GCM tag.");
    }
    const cryptoKey = await globalThis.crypto.subtle.importKey(
      "raw",
      toBufferSource(key),
      { name: "AES-GCM" },
      false,
      ["decrypt"],
    );
    try {
      const decrypted = await globalThis.crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: toBufferSource(nonce),
          additionalData: toBufferSource(aad),
          tagLength: E2EE_TAG_BYTES * 8,
        },
        cryptoKey,
        toBufferSource(ciphertextAndTag),
      );
      return new Uint8Array(decrypted);
    } catch (cause) {
      throw new E2eeError("auth_failed", "AEAD authentication failed.", { cause });
    }
  },
};

export const randomBytes = (length: number): Uint8Array => {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
};

export const sha256 = (data: Uint8Array): Uint8Array => nobleSha256(data);

export const hmacSha256 = (key: Uint8Array, data: Uint8Array): Uint8Array =>
  hmac(nobleSha256, key, data);

export const hkdfSha256 = (
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array | string,
  length: number,
): Uint8Array =>
  hkdf(nobleSha256, ikm, salt, typeof info === "string" ? utf8ToBytes(info) : info, length);

export interface X25519KeyPair {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
}

export const generateX25519KeyPair = (): X25519KeyPair => {
  const privateKey = randomBytes(32);
  const publicKey = x25519.getPublicKey(privateKey);
  return { privateKey, publicKey };
};

export const x25519SharedSecret = (privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array => {
  if (privateKey.byteLength !== 32 || publicKey.byteLength !== 32) {
    throw new E2eeError("invalid_format", "X25519 keys must be 32 bytes.");
  }
  const shared = x25519.getSharedSecret(privateKey, publicKey);
  let allZero = 0;
  for (const byte of shared) {
    allZero |= byte;
  }
  if (allZero === 0) {
    throw new E2eeError("auth_failed", "Invalid X25519 low-order public key.");
  }
  return shared;
};

export interface MlKem768KeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

export interface MlKem768Encapsulation {
  readonly cipherText: Uint8Array;
  readonly sharedSecret: Uint8Array;
}

export const generateMlKem768KeyPair = (): MlKem768KeyPair => {
  const seed = randomBytes(64);
  try {
    return ml_kem768.keygen(seed);
  } finally {
    seed.fill(0);
  }
};

export const mlKem768Encapsulate = (publicKey: Uint8Array): MlKem768Encapsulation => {
  if (publicKey.byteLength !== E2EE_MLKEM768_PUBLIC_KEY_BYTES) {
    throw new E2eeError(
      "invalid_format",
      `ML-KEM-768 public key must be ${E2EE_MLKEM768_PUBLIC_KEY_BYTES} bytes.`,
    );
  }
  const msg = randomBytes(32);
  try {
    return ml_kem768.encapsulate(publicKey, msg);
  } catch (cause) {
    if (cause instanceof E2eeError) throw cause;
    throw new E2eeError("invalid_format", "Invalid ML-KEM-768 public key.", { cause });
  } finally {
    msg.fill(0);
  }
};

export const mlKem768Decapsulate = (cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array => {
  if (cipherText.byteLength !== E2EE_MLKEM768_CIPHERTEXT_BYTES) {
    throw new E2eeError(
      "invalid_format",
      `ML-KEM-768 ciphertext must be ${E2EE_MLKEM768_CIPHERTEXT_BYTES} bytes.`,
    );
  }
  if (secretKey.byteLength !== E2EE_MLKEM768_SECRET_KEY_BYTES) {
    throw new E2eeError(
      "invalid_format",
      `ML-KEM-768 secret key must be ${E2EE_MLKEM768_SECRET_KEY_BYTES} bytes.`,
    );
  }
  return ml_kem768.decapsulate(cipherText, secretKey);
};

export const buildWsNonce = (direction: E2eeDirection, seq: bigint): Uint8Array => {
  const nonce = new Uint8Array(E2EE_NONCE_BYTES);
  nonce[0] = direction;
  nonce.set(encodeUint64BE(seq), 4);
  return nonce;
};

export const buildHttpChunkNonce = (direction: E2eeDirection, chunkIdx: number): Uint8Array => {
  const nonce = new Uint8Array(E2EE_NONCE_BYTES);
  nonce[0] = direction;
  nonce.set(encodeUint32BE(chunkIdx), 8);
  return nonce;
};
