import { webCryptoAead, type E2eeAead } from "@t3tools/shared/e2ee/crypto";
import { E2eeError } from "@t3tools/shared/e2ee/protocol";
import { requireOptionalNativeModule } from "expo";
import * as ExpoCrypto from "expo-crypto";

// Hermes has no WebCrypto globalThis.crypto.getRandomValues; install expo-crypto before E2EE runs.
if (typeof globalThis.crypto?.getRandomValues !== "function") {
  const target = (globalThis.crypto ?? {}) as {
    getRandomValues?: <T extends ArrayBufferView>(array: T) => T;
  };
  target.getRandomValues = (array) => ExpoCrypto.getRandomValues(array as never) as typeof array;
  if (globalThis.crypto === undefined) {
    (globalThis as { crypto?: unknown }).crypto = target;
  }
}

interface T3E2eeCryptoNativeModule {
  seal(
    key: Uint8Array,
    nonce: Uint8Array,
    plaintext: Uint8Array,
    aad: Uint8Array,
  ): Promise<Uint8Array>;
  open(
    key: Uint8Array,
    nonce: Uint8Array,
    ciphertextAndTag: Uint8Array,
    aad: Uint8Array,
  ): Promise<Uint8Array>;
}

const nativeCrypto = requireOptionalNativeModule<T3E2eeCryptoNativeModule>("T3E2eeCrypto");

const fallbackAead: E2eeAead = {
  async seal(key, nonce, plaintext, aad) {
    if (typeof globalThis.crypto?.subtle?.importKey !== "function") {
      throw new E2eeError(
        "auth_failed",
        "End-to-end encryption requires a newer version of Snow Code with native AES-GCM support. Please update the app.",
      );
    }
    return webCryptoAead.seal(key, nonce, plaintext, aad);
  },
  async open(key, nonce, ciphertextAndTag, aad) {
    if (typeof globalThis.crypto?.subtle?.importKey !== "function") {
      throw new E2eeError(
        "auth_failed",
        "End-to-end encryption requires a newer version of Snow Code with native AES-GCM support. Please update the app.",
      );
    }
    return webCryptoAead.open(key, nonce, ciphertextAndTag, aad);
  },
};

/** Uses native iOS CryptoKit AES-256-GCM when available, falling back to WebCrypto or failing closed. */
export const mobileE2eeAead: E2eeAead =
  nativeCrypto !== null
    ? {
        async seal(key, nonce, plaintext, aad) {
          return new Uint8Array(await nativeCrypto.seal(key, nonce, plaintext, aad));
        },
        async open(key, nonce, ciphertextAndTag, aad) {
          try {
            return new Uint8Array(await nativeCrypto.open(key, nonce, ciphertextAndTag, aad));
          } catch (cause) {
            throw new E2eeError("auth_failed", "Native AES-256-GCM authentication failed.", {
              cause,
            });
          }
        },
      }
    : fallbackAead;
