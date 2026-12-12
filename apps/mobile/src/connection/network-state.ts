import {
  Connectivity,
  type NetworkStatus,
  type NetworkTransport,
} from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as Network from "expo-network";
import type { AppStateStatus } from "react-native";

export interface RemovableSubscription {
  readonly remove: () => void;
}

export interface MobileNetworkAdapter {
  readonly getNetworkState: () => Promise<Network.NetworkState>;
  readonly addNetworkStateListener: (
    listener: (state: Network.NetworkState) => void,
  ) => RemovableSubscription;
  readonly addAppStateListener: (
    listener: (state: AppStateStatus) => void,
  ) => RemovableSubscription;
  readonly setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
}

const FOREGROUND_OFFLINE_RECHECK_DELAY_MS = 1_500;

interface PendingRead {
  readonly order: number;
  readonly promise: Promise<Network.NetworkState>;
}

interface PendingForegroundBroadcast {
  readonly order: number;
  readonly targets: Set<(status: NetworkStatus) => void>;
}

function networkStatusFromState(state: Network.NetworkState): NetworkStatus {
  if (state.isConnected === false) {
    return "offline";
  }
  if (state.isConnected === true) {
    return "online";
  }
  return "unknown";
}

// oxlint-disable typescript/no-unsafe-enum-comparison -- NetworkStateType members are these strings at runtime; expo-network stays a type-only import here
function networkTransportFromState(state: Network.NetworkState): NetworkTransport {
  switch (state.type) {
    case "CELLULAR":
      return "cellular";
    case "WIFI":
      return "wifi";
    case "ETHERNET":
      return "ethernet";
    default:
      return "unknown";
  }
}
// oxlint-enable typescript/no-unsafe-enum-comparison

export function createMobileNetworkState(adapter: MobileNetworkAdapter) {
  let order = 0;
  let latestResolved: {
    readonly order: number;
    readonly state: Network.NetworkState;
  } | null = null;
  let inFlight: PendingRead | null = null;
  let pendingForeground: PendingForegroundBroadcast | null = null;

  const setTimer = adapter.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = adapter.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle));
  let offlineRecheckTimer: ReturnType<typeof setTimeout> | null = null;

  const statusListeners = new Set<(status: NetworkStatus) => void>();
  const stateListeners = new Set<(state: Network.NetworkState) => void>();
  let networkSubscription: RemovableSubscription | null = null;
  let appStateSubscription: RemovableSubscription | null = null;
  let attachingAppState = false;

  const clearOfflineRecheck = () => {
    if (offlineRecheckTimer === null) {
      return;
    }
    const timer = offlineRecheckTimer;
    offlineRecheckTimer = null;
    clearTimer(timer);
  };

  const needsAppStateSubscription = () => statusListeners.size > 0 || inFlight !== null;

  const clearInFlight = () => {
    if (inFlight === null) {
      return;
    }
    inFlight = null;
    syncAppStateSubscription();
  };

  const startOrJoinRead = (): PendingRead => {
    if (inFlight !== null) {
      return inFlight;
    }

    const readOrder = ++order;
    let raw: Promise<Network.NetworkState>;
    try {
      raw = adapter.getNetworkState();
    } catch (error) {
      return { order: readOrder, promise: Promise.reject(error) };
    }

    const promise = Promise.resolve(raw).then(
      (state) => {
        if (inFlight?.promise === promise) {
          clearInFlight();
        }
        if (latestResolved !== null && latestResolved.order > readOrder) {
          return latestResolved.state;
        }
        latestResolved = { order: readOrder, state };
        return state;
      },
      (error) => {
        if (inFlight?.promise === promise) {
          clearInFlight();
        }
        if (latestResolved !== null && latestResolved.order > readOrder) {
          return latestResolved.state;
        }
        throw error;
      },
    );

    const pending: PendingRead = { order: readOrder, promise };
    inFlight = pending;
    syncAppStateSubscription();
    return pending;
  };

  const readNetworkState = () => startOrJoinRead().promise;

  const syncNetworkSubscription = () => {
    const needed = statusListeners.size > 0 || stateListeners.size > 0;
    if (needed && networkSubscription === null) {
      const subscription = adapter.addNetworkStateListener((state) => {
        const eventOrder = ++order;
        latestResolved = { order: eventOrder, state };
        pendingForeground = null;
        clearInFlight();
        const status = networkStatusFromState(state);
        if (status === "online") {
          clearOfflineRecheck();
        }
        for (const listener of Array.from(statusListeners)) {
          if (statusListeners.has(listener)) {
            listener(status);
          }
        }
        for (const listener of Array.from(stateListeners)) {
          if (stateListeners.has(listener)) {
            listener(state);
          }
        }
      });
      if (statusListeners.size === 0 && stateListeners.size === 0) {
        subscription.remove();
      } else {
        networkSubscription = subscription;
      }
    } else if (!needed && networkSubscription !== null) {
      const subscription = networkSubscription;
      networkSubscription = null;
      clearInFlight();
      subscription.remove();
    }
  };

  const scheduleOfflineRecheck = () => {
    clearOfflineRecheck();
    offlineRecheckTimer = setTimer(() => {
      offlineRecheckTimer = null;
      runForegroundRead(false);
    }, FOREGROUND_OFFLINE_RECHECK_DELAY_MS);
  };

  const runForegroundRead = (allowOfflineRecheck: boolean) => {
    if (statusListeners.size === 0) {
      return;
    }
    const read = startOrJoinRead();
    if (pendingForeground !== null && pendingForeground.order === read.order) {
      for (const listener of statusListeners) {
        pendingForeground.targets.add(listener);
      }
      return;
    }
    const broadcast: PendingForegroundBroadcast = {
      order: read.order,
      targets: new Set(statusListeners),
    };
    pendingForeground = broadcast;
    void read.promise
      .then((state) => {
        if (pendingForeground !== broadcast) {
          return;
        }
        pendingForeground = null;
        if (latestResolved !== null && latestResolved.order > read.order) {
          return;
        }
        const status = networkStatusFromState(state);
        for (const listener of broadcast.targets) {
          if (statusListeners.has(listener)) {
            listener(status);
          }
        }
        if (allowOfflineRecheck && status === "offline" && statusListeners.size > 0) {
          scheduleOfflineRecheck();
        }
      })
      .catch(() => {
        if (pendingForeground === broadcast) {
          pendingForeground = null;
        }
      });
  };

  const syncAppStateSubscription = () => {
    if (attachingAppState) {
      return;
    }
    const needed = needsAppStateSubscription();
    if (needed && appStateSubscription === null) {
      attachingAppState = true;
      let subscription: RemovableSubscription;
      try {
        subscription = adapter.addAppStateListener((appState) => {
          if (appState === "background") {
            // Do not reuse a pre-background read after returning to the foreground.
            clearOfflineRecheck();
            pendingForeground = null;
            clearInFlight();
            return;
          }
          if (appState !== "active" || statusListeners.size === 0) {
            return;
          }
          clearOfflineRecheck();
          runForegroundRead(true);
        });
      } finally {
        attachingAppState = false;
      }
      if (!needsAppStateSubscription()) {
        subscription.remove();
      } else {
        appStateSubscription = subscription;
      }
    } else if (!needed && appStateSubscription !== null) {
      const subscription = appStateSubscription;
      appStateSubscription = null;
      clearOfflineRecheck();
      pendingForeground = null;
      subscription.remove();
    }
  };

  const subscribeStatus = (listener: (status: NetworkStatus) => void) => {
    statusListeners.add(listener);
    syncNetworkSubscription();
    syncAppStateSubscription();
    return () => {
      statusListeners.delete(listener);
      if (statusListeners.size === 0) {
        clearOfflineRecheck();
        pendingForeground = null;
      }
      syncNetworkSubscription();
      syncAppStateSubscription();
    };
  };

  const subscribeState = (listener: (state: Network.NetworkState) => void) => {
    stateListeners.add(listener);
    syncNetworkSubscription();
    return () => {
      stateListeners.delete(listener);
      syncNetworkSubscription();
    };
  };

  const layerConnectivity = Connectivity.layer({
    status: Effect.tryPromise({
      try: readNetworkState,
      catch: () => undefined,
    }).pipe(
      Effect.match({
        onFailure: () => "unknown" as const,
        onSuccess: networkStatusFromState,
      }),
    ),
    transport: Effect.tryPromise({
      try: readNetworkState,
      catch: () => undefined,
    }).pipe(
      Effect.match({
        onFailure: () => "unknown" as const,
        onSuccess: networkTransportFromState,
      }),
    ),
    changes: Stream.callback((queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          subscribeStatus((status) => {
            Queue.offerUnsafe(queue, status);
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      ).pipe(Effect.asVoid),
    ),
  });

  /** Wake connections on network path changes; online/offline misses Wi-Fi-to-cellular moves. */
  const networkPathChanges: Stream.Stream<"network-changed"> = Stream.callback((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let active = true;
        let previous: Network.NetworkStateType | undefined;
        const record = (state: Network.NetworkState) => {
          const type = state.isConnected === true ? state.type : undefined;
          if (previous !== undefined && type !== undefined && type !== previous) {
            Queue.offerUnsafe(queue, "network-changed");
          }
          previous = type ?? previous;
        };
        const unsubscribe = subscribeState(record);
        // Seed the current type: the listener reports only changes and would miss the first move.
        void readNetworkState()
          .then((state) => {
            if (active && previous === undefined && state.isConnected === true) {
              previous = state.type;
            }
          })
          .catch(() => undefined);
        return () => {
          active = false;
          unsubscribe();
        };
      }),
      (close) => Effect.sync(close),
    ).pipe(Effect.asVoid),
  );

  return {
    layerConnectivity,
    networkPathChanges,
    readNetworkState,
  };
}
