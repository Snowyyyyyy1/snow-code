import { webCryptoAead, type E2eeAead } from "@t3tools/shared/e2ee/crypto";
import {
  E2EE_AES_KEY_BYTES,
  E2EE_DEVICE_KEY_ID_BYTES,
  type E2eeHandshakeSuite,
  fromBase64Url,
  toBase64Url,
} from "@t3tools/shared/e2ee/protocol";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export interface E2eeClientKey {
  readonly environmentId: string;
  readonly deviceKeyId: Uint8Array;
  readonly deviceKeyIdB64u: string;
  readonly deviceKey: Uint8Array;
  readonly suite?: E2eeHandshakeSuite;
}

export interface PersistedE2eeDeviceKey {
  readonly version: 1;
  readonly environmentId: string;
  readonly deviceKeyId: string;
  readonly deviceKeyB64u: string;
  readonly suite?: E2eeHandshakeSuite;
}

export interface E2eeKeyBackingStore {
  readonly getItem: (key: string) => Promise<string | null> | string | null;
  readonly setItem: (key: string, value: string) => Promise<void> | void;
  readonly removeItem: (key: string) => Promise<void> | void;
}

const STORAGE_KEY_PREFIX = "snow.e2ee.v1.deviceKey.";

export const E2EE_WS_REVOKED_CLOSE_CODE = 4410;

export interface E2eeClientKeyStoreShape {
  readonly aead: E2eeAead;
  readonly get: (environmentId: string) => Effect.Effect<Option.Option<E2eeClientKey>>;
  readonly save: (key: E2eeClientKey) => Effect.Effect<void>;
  readonly remove: (environmentId: string) => Effect.Effect<void>;
  readonly removeByOrigin: (origin: string) => Promise<void>;
  readonly bindOrigin: (origin: string, environmentId: string) => Effect.Effect<void>;
  readonly isOriginBound: (origin: string) => boolean;
  readonly resolveByOrigin: (origin: string) => Promise<E2eeClientKey | null>;
}

const keyRevokers = new WeakMap<E2eeClientKey, () => Promise<void>>();

export type E2eeClientKeyRevokedListener = (key: E2eeClientKey) => void;

const revokedListeners = new Set<E2eeClientKeyRevokedListener>();

/**
 * Subscribes to device-key revocations reported by the server so plaintext derived from the
 * revoked key (decrypted asset caches, prefetched media) can be dropped. Returns an unsubscribe.
 */
export const addE2eeClientKeyRevokedListener = (
  listener: E2eeClientKeyRevokedListener,
): (() => void) => {
  revokedListeners.add(listener);
  return () => {
    revokedListeners.delete(listener);
  };
};

/**
 * Deletes a previously stored client E2EE device key when the server reports it revoked
 * (`401 unknown_device` or WS close `4410`), leaving origin binding intact so follow-up calls
 * fail closed instead of downgrading to plaintext.
 */
export const revokeStoredClientKey = async (key: E2eeClientKey): Promise<void> => {
  const revoke = keyRevokers.get(key);
  if (revoke !== undefined) {
    await revoke();
  }
  for (const listener of revokedListeners) {
    try {
      listener(key);
    } catch {
      // Revocation cleanup listeners are best-effort.
    }
  }
};

export class E2eeClientKeyStore extends Context.Service<
  E2eeClientKeyStore,
  E2eeClientKeyStoreShape
>()("@t3tools/client-runtime/e2ee/e2eeKeyStore/E2eeClientKeyStore") {}

const normalizeOrigin = (value: string): string => {
  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
};

const decodePersisted = (raw: string | null): E2eeClientKey | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedE2eeDeviceKey>;
    if (
      parsed.version !== 1 ||
      typeof parsed.environmentId !== "string" ||
      typeof parsed.deviceKeyId !== "string" ||
      typeof parsed.deviceKeyB64u !== "string"
    ) {
      return null;
    }
    const deviceKeyId = fromBase64Url(parsed.deviceKeyId);
    const deviceKey = fromBase64Url(parsed.deviceKeyB64u);
    if (
      deviceKeyId.byteLength !== E2EE_DEVICE_KEY_ID_BYTES ||
      deviceKey.byteLength !== E2EE_AES_KEY_BYTES
    ) {
      return null;
    }
    const suite: E2eeHandshakeSuite = parsed.suite === "v2-pq" ? "v2-pq" : "v1";
    return {
      environmentId: parsed.environmentId,
      deviceKeyId,
      deviceKeyIdB64u: parsed.deviceKeyId,
      deviceKey,
      suite,
    };
  } catch {
    return null;
  }
};

const encodePersisted = (key: E2eeClientKey): string =>
  JSON.stringify({
    version: 1,
    environmentId: key.environmentId,
    deviceKeyId: key.deviceKeyIdB64u,
    deviceKeyB64u: toBase64Url(key.deviceKey),
    ...(key.suite !== undefined ? { suite: key.suite } : {}),
  } satisfies PersistedE2eeDeviceKey);

export const makeE2eeClientKeyStore = (
  storage: E2eeKeyBackingStore,
  aead: E2eeAead = webCryptoAead,
): E2eeClientKeyStoreShape => {
  const cache = new Map<string, E2eeClientKey>();
  const originToEnvironment = new Map<string, string>();

  const evictKeyOnly = async (environmentId: string): Promise<void> => {
    cache.delete(environmentId);
    await Promise.resolve(storage.removeItem(`${STORAGE_KEY_PREFIX}${environmentId}`));
  };

  const trackKey = (key: E2eeClientKey): E2eeClientKey => {
    keyRevokers.set(key, () => evictKeyOnly(key.environmentId));
    return key;
  };

  const loadEnvironmentKey = async (environmentId: string): Promise<E2eeClientKey | null> => {
    const cached = cache.get(environmentId);
    if (cached !== undefined) return cached;
    const raw = await storage.getItem(`${STORAGE_KEY_PREFIX}${environmentId}`);
    const decoded = decodePersisted(raw);
    if (decoded !== null) {
      trackKey(decoded);
      cache.set(environmentId, decoded);
    }
    return decoded;
  };

  return E2eeClientKeyStore.of({
    aead,
    get: Effect.fn("E2eeClientKeyStore.get")(function* (environmentId: string) {
      const found = yield* Effect.promise(() => loadEnvironmentKey(environmentId));
      return Option.fromNullishOr(found);
    }),
    save: Effect.fn("E2eeClientKeyStore.save")(function* (key: E2eeClientKey) {
      trackKey(key);
      cache.set(key.environmentId, key);
      yield* Effect.promise(() =>
        Promise.resolve(
          storage.setItem(`${STORAGE_KEY_PREFIX}${key.environmentId}`, encodePersisted(key)),
        ),
      );
    }),
    remove: Effect.fn("E2eeClientKeyStore.remove")(function* (environmentId: string) {
      cache.delete(environmentId);
      for (const [origin, envId] of originToEnvironment) {
        if (envId === environmentId) originToEnvironment.delete(origin);
      }
      yield* Effect.promise(() =>
        Promise.resolve(storage.removeItem(`${STORAGE_KEY_PREFIX}${environmentId}`)),
      );
    }),
    removeByOrigin: async (origin: string) => {
      const envId = originToEnvironment.get(normalizeOrigin(origin));
      if (envId === undefined) return;
      await evictKeyOnly(envId);
    },
    bindOrigin: Effect.fn("E2eeClientKeyStore.bindOrigin")(
      (origin: string, environmentId: string) =>
        Effect.sync(() => {
          originToEnvironment.set(normalizeOrigin(origin), environmentId);
        }),
    ),
    isOriginBound: (origin: string) => originToEnvironment.has(normalizeOrigin(origin)),
    resolveByOrigin: async (origin: string) => {
      const envId = originToEnvironment.get(normalizeOrigin(origin));
      if (envId === undefined) return null;
      return loadEnvironmentKey(envId);
    },
  });
};

const layerE2eeKeyStore = (
  storage: E2eeKeyBackingStore,
  aead: E2eeAead = webCryptoAead,
): Layer.Layer<E2eeClientKeyStore> =>
  Layer.succeed(E2eeClientKeyStore, makeE2eeClientKeyStore(storage, aead));

export const layerMemoryE2eeKeyStore = (
  aead: E2eeAead = webCryptoAead,
): Layer.Layer<E2eeClientKeyStore> => {
  const map = new Map<string, string>();
  return layerE2eeKeyStore(
    {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
      removeItem: (key) => {
        map.delete(key);
      },
    },
    aead,
  );
};
