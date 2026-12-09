import { webCryptoAead, type E2eeAead } from "@t3tools/shared/e2ee/crypto";
import { E2eeError } from "@t3tools/shared/e2ee/protocol";

export const nitroE2eeAead: E2eeAead = {
  async seal(key, nonce, plaintext, aad) {
    if (typeof globalThis.crypto?.subtle?.importKey !== "function") {
      throw new E2eeError(
        "auth_failed",
        "End-to-end encryption requires native AES-GCM or WebCrypto support. Please update the app.",
      );
    }
    return webCryptoAead.seal(key, nonce, plaintext, aad);
  },
  async open(key, nonce, ciphertextAndTag, aad) {
    if (typeof globalThis.crypto?.subtle?.importKey !== "function") {
      throw new E2eeError(
        "auth_failed",
        "End-to-end encryption requires native AES-GCM or WebCrypto support. Please update the app.",
      );
    }
    return webCryptoAead.open(key, nonce, ciphertextAndTag, aad);
  },
};
