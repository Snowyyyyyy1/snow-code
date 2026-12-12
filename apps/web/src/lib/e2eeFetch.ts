import { createE2eeFetch } from "@t3tools/client-runtime/e2ee/fetch";
import type { E2eeClientKeyStoreShape } from "@t3tools/client-runtime/e2ee/key-store";
import { E2eeError } from "@t3tools/shared/e2ee/protocol";

let attachedKeyStore: E2eeClientKeyStoreShape | null = null;

export function attachE2eeKeyStore(store: E2eeClientKeyStoreShape | null): void {
  attachedKeyStore = store;
}

export function isE2eeOrigin(urlOrOrigin: string): boolean {
  return attachedKeyStore?.isOriginBound(urlOrOrigin) ?? false;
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

/**
 * Saves the file at `url`. An end-to-end encrypted relay refuses a plain link, so for those
 * origins the file comes through the encrypted tunnel and is saved from memory.
 */
export async function downloadFile(url: string, fileName: string): Promise<void> {
  let href = url;
  if (isE2eeOrigin(url)) {
    const response = await e2eeFetch(url);
    if (!response.ok) return;
    href = URL.createObjectURL(await response.blob());
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
  }
  const link = document.createElement("a");
  link.href = href;
  link.download = fileName;
  link.click();
}
