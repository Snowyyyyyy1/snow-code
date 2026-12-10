import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import {
  addE2eeClientKeyRevokedListener,
  E2eeClientKeyStore,
  makeE2eeClientKeyStore,
} from "@t3tools/client-runtime/e2ee/key-store";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import * as SecureStore from "expo-secure-store";

import * as Dpop from "../features/cloud/dpop";
import * as ManagedRelayLayer from "../features/cloud/managedRelayLayer";
import { resolveCloudPublicConfig } from "../features/cloud/publicConfig";
import { mobileE2eeAead } from "../native/e2eeCrypto";
import * as NativeWebSocket from "../native/nativeWebSocket";
import * as Persistence from "../persistence/layer";
import { e2eeAssetCache } from "./e2eeAssetCache";
import { attachE2eeKeyStore, e2eeFetch, isE2eeOrigin } from "./e2eeFetch";
import { disposeOnFoundationReplace, type FoundationHotModule } from "./foundation-fast-refresh";
import { isProtectedDataAvailableSync, whenProtectedDataAvailable } from "./protectedData";

export { e2eeFetch, isE2eeOrigin };

declare const module: { readonly hot?: FoundationHotModule } | undefined;

function configuredRelayUrl(): string {
  return resolveCloudPublicConfig().relay.url ?? "http://relay.invalid";
}

const e2eeKeyStore = makeE2eeClientKeyStore(
  {
    getItem: (key) => SecureStore.getItemAsync(key),
    setItem: (key, value) => SecureStore.setItemAsync(key, value),
    removeItem: (key) => SecureStore.deleteItemAsync(key),
  },
  mobileE2eeAead,
);
attachE2eeKeyStore(e2eeKeyStore);
// A revoked key must never again serve bytes it decrypted; drop that environment's
// cached assets as soon as the server reports the revocation.
addE2eeClientKeyRevokedListener((key) => {
  void e2eeAssetCache.purgeEnvironment(key.environmentId);
});

const layerE2eeKeyStore = Layer.succeed(E2eeClientKeyStore, e2eeKeyStore);
const layerHttpClient = layerRemoteHttpClient((input, init) => globalThis.fetch(input, init), {
  e2ee: {
    resolveKey: e2eeKeyStore.resolveByOrigin,
    isOriginBound: e2eeKeyStore.isOriginBound,
    aead: e2eeKeyStore.aead,
  },
});

type RuntimeLayerSource =
  | ReturnType<typeof ManagedRelayLayer.layer>
  | typeof NativeWebSocket.layer
  | typeof Dpop.layer
  | typeof layerE2eeKeyStore
  | typeof layerHttpClient
  | typeof Persistence.layer;

const layerRuntime = Layer.merge(
  ManagedRelayLayer.layer(configuredRelayUrl()),
  NativeWebSocket.layer,
).pipe(
  Layer.provideMerge(Dpop.layer),
  Layer.provideMerge(layerE2eeKeyStore),
  Layer.provideMerge(layerHttpClient),
  Layer.provideMerge(Persistence.layer),
  // These layers read the keychain and the database while they build, and a
  // failed build is kept for the life of the process.
  Layer.provide(
    Layer.effectDiscard(
      Effect.suspend(() =>
        isProtectedDataAvailableSync() ? Effect.void : Effect.promise(whenProtectedDataAvailable),
      ),
    ),
  ),
);

export const runtime: ManagedRuntime.ManagedRuntime<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = ManagedRuntime.make(layerRuntime);

export const layer: Layer.Layer<
  Layer.Success<RuntimeLayerSource>,
  Layer.Error<RuntimeLayerSource>
> = Layer.effectContext(runtime.contextEffect);

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () =>
  runtime.dispose(),
);
