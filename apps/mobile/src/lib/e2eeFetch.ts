import { createE2eeFetch } from "@t3tools/client-runtime/e2ee/fetch";
import type {
  E2eeClientKey,
  E2eeClientKeyStoreShape,
} from "@t3tools/client-runtime/e2ee/key-store";
import { E2eeError } from "@t3tools/shared/e2ee/protocol";

let attachedKeyStore: E2eeClientKeyStoreShape | null = null;

export function attachE2eeKeyStore(store: E2eeClientKeyStoreShape | null): void {
  attachedKeyStore = store;
}

export function isE2eeOrigin(urlOrOrigin: string): boolean {
  return attachedKeyStore?.isOriginBound(urlOrOrigin) ?? false;
}

export function resolveE2eeKey(
  origin: string,
): Promise<E2eeClientKey | null> | E2eeClientKey | null {
  return attachedKeyStore?.resolveByOrigin(origin) ?? null;
}

export const e2eeFetch: typeof globalThis.fetch = createE2eeFetch(
  (input, init) => globalThis.fetch(input, init),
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
