import { createE2eeFetch } from "@t3tools/client-runtime/e2ee/fetch";
import type { E2eeClientKeyStoreShape } from "@t3tools/client-runtime/e2ee/key-store";
import { E2eeError } from "@t3tools/shared/e2ee/protocol";

let attachedKeyStore: E2eeClientKeyStoreShape | null = null;
let attachedBaseFetch: typeof globalThis.fetch | null = null;

export function attachE2eeKeyStore(
  store: E2eeClientKeyStoreShape | null,
  baseFetch?: typeof globalThis.fetch | null,
): void {
  attachedKeyStore = store;
  if (baseFetch !== undefined) {
    attachedBaseFetch = baseFetch;
  }
}

export function isE2eeOrigin(urlOrOrigin: string): boolean {
  return attachedKeyStore?.isOriginBound(urlOrOrigin) ?? false;
}

export const e2eeFetch: typeof globalThis.fetch = createE2eeFetch(
  (input, init) => (attachedBaseFetch ?? globalThis.fetch)(input, init),
  {
    resolveKey: (origin) => attachedKeyStore?.resolveByOrigin(origin) ?? null,
    isOriginBound: (origin) => attachedKeyStore?.isOriginBound(origin) ?? false,
    aead: {
      seal(key, nonce, plaintext, aad) {
        if (!attachedKeyStore) {
          return Promise.reject(new E2eeError("auth_failed", "E2EE key store is not initialized."));
        }
        return attachedKeyStore.aead.seal(key, nonce, plaintext, aad);
      },
      open(key, nonce, ciphertextAndTag, aad) {
        if (!attachedKeyStore) {
          return Promise.reject(new E2eeError("auth_failed", "E2EE key store is not initialized."));
        }
        return attachedKeyStore.aead.open(key, nonce, ciphertextAndTag, aad);
      },
    },
  },
);
