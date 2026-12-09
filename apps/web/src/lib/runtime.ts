import * as ManagedRuntime from "effect/ManagedRuntime";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import { E2eeClientKeyStore, makeE2eeClientKeyStore } from "@t3tools/client-runtime/e2ee/key-store";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { webCryptoAead } from "@t3tools/shared/e2ee/crypto";
import { attachE2eeKeyStore } from "./e2eeFetch";
import * as PrimaryEnvironmentHttpClient from "../environments/primary/httpClient";
import * as PrimaryEnvironmentHttpLayer from "../environments/primary/httpLayer";

import * as Dpop from "../cloud/dpop";
import * as ManagedRelayLayer from "../cloud/managedRelayLayer";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";
import * as ClientTracer from "../observability/clientTracer";

function configuredRelayUrl(): string {
  return resolveCloudPublicConfig().relayUrl ?? "http://relay.invalid";
}

const fallbackE2eeStorage = new Map<string, string>();
const e2eeKeyStore = makeE2eeClientKeyStore(
  {
    getItem: async (key) => {
      try {
        if (typeof globalThis.localStorage !== "undefined") {
          return globalThis.localStorage.getItem(key);
        }
      } catch {
        // Fall back to in-memory storage when localStorage is unavailable.
      }
      return fallbackE2eeStorage.get(key) ?? null;
    },
    setItem: async (key, value) => {
      try {
        if (typeof globalThis.localStorage !== "undefined") {
          globalThis.localStorage.setItem(key, value);
          return;
        }
      } catch {
        // Fall back to in-memory storage when localStorage is unavailable.
      }
      fallbackE2eeStorage.set(key, value);
    },
    removeItem: async (key) => {
      try {
        if (typeof globalThis.localStorage !== "undefined") {
          globalThis.localStorage.removeItem(key);
          return;
        }
      } catch {
        // Fall back to in-memory storage when localStorage is unavailable.
      }
      fallbackE2eeStorage.delete(key);
    },
  },
  webCryptoAead,
);
attachE2eeKeyStore(e2eeKeyStore);
const layerE2eeKeyStore = Layer.succeed(E2eeClientKeyStore, e2eeKeyStore);

const layerHttpClient = layerRemoteHttpClient((input, init) => globalThis.fetch(input, init), {
  e2ee: {
    resolveKey: e2eeKeyStore.resolveByOrigin,
    isOriginBound: e2eeKeyStore.isOriginBound,
    aead: e2eeKeyStore.aead,
  },
});
type RuntimeLayerSource =
  | typeof layerE2eeKeyStore
  | typeof layerHttpClient
  | typeof Dpop.layer
  | typeof Socket.layerWebSocketConstructorGlobal
  | typeof ClientTracer.layer
  | ReturnType<typeof ManagedRelayLayer.layer>;

const primaryHttpRuntime = ManagedRuntime.make(
  PrimaryEnvironmentHttpClient.layer.pipe(Layer.provide(PrimaryEnvironmentHttpLayer.layer)),
);

export type PrimaryHttpEffectRunner = <A, E>(
  effect: Effect.Effect<A, E, PrimaryEnvironmentHttpClient.PrimaryEnvironmentHttpClient>,
) => Promise<A>;

const livePrimaryHttpRunner: PrimaryHttpEffectRunner = (effect) =>
  primaryHttpRuntime.runPromise(effect);

let primaryHttpRunner = livePrimaryHttpRunner;

export const runPrimaryHttp = <A, E>(
  effect: Effect.Effect<A, E, PrimaryEnvironmentHttpClient.PrimaryEnvironmentHttpClient>,
) => primaryHttpRunner(effect);

export function __setPrimaryHttpRunnerForTests(runner?: PrimaryHttpEffectRunner): void {
  primaryHttpRunner = runner ?? livePrimaryHttpRunner;
}

const layerRuntime = Layer.mergeAll(
  layerE2eeKeyStore,
  layerHttpClient,
  Dpop.layer,
  Socket.layerWebSocketConstructorGlobal,
  ClientTracer.layer,
  ManagedRelayLayer.layer(configuredRelayUrl()).pipe(
    Layer.provide(Layer.mergeAll(layerHttpClient, Dpop.layer)),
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
