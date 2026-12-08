import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId } from "@t3tools/contracts";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { runtime } from "../../lib/runtime";
import { loadOrCreateAgentAwarenessDeviceId, loadPreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import {
  addAgentLiveActivityPushToStartTokenListener,
  clearAgentLiveActivityDirectReporter,
  configureAgentLiveActivityDirectReporter,
  dismissEndedAgentLiveActivities,
  getAgentLiveActivities,
} from "./agentLiveActivity";
import { supportsAgentAwarenessPush } from "./capabilities";
import {
  makeHostLiveActivitySync,
  makeHostPushSync,
  selectAndDeduplicateLiveActivities,
  type HostLiveActivityContext,
  type HostPushContext,
  type HostPushStatus,
} from "./hostPushSync";
import { resolveApsEnvironment } from "./registrationPayload";
import {
  isAgentAwarenessCloudLinked,
  setDirectLiveActivityHooks,
  subscribeAgentAwarenessRegistrationStatus,
} from "./remoteRegistration";

const registerHostPushDevice = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "agent-awareness:host-push:register",
  tag: WS_METHODS.directPushRegisterDevice,
});

const unregisterHostPushDevice = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "agent-awareness:host-push:unregister",
  tag: WS_METHODS.directPushUnregisterDevice,
});

const registerHostLiveActivity = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "agent-awareness:host-live-activity:register",
  tag: WS_METHODS.directPushRegisterLiveActivity,
});

async function readIosPushToken(): Promise<string | null> {
  try {
    const token = await Notifications.getDevicePushTokenAsync();
    return token.type === "ios" && typeof token.data === "string" && token.data.trim().length > 0
      ? token.data.trim()
      : null;
  } catch {
    // A build without the aps-environment entitlement gets no token.
    return null;
  }
}

async function readContext(): Promise<HostPushContext> {
  const [preferences, permissions, deviceId] = await Promise.all([
    loadPreferences().catch(() => null),
    Notifications.getPermissionsAsync().catch(() => null),
    loadOrCreateAgentAwarenessDeviceId(),
  ]);
  const base = {
    platform: Platform.OS,
    cloudLinked: isAgentAwarenessCloudLinked(),
    enabled: preferences?.hostPushEnabled !== false,
    permissionGranted: permissions?.granted === true,
    deviceId,
    environmentIds: appAtomRegistry.get(connectedEnvironmentIdsAtom),
  };
  const bundleId = Constants.expoConfig?.ios?.bundleIdentifier?.trim();
  const pushToken =
    base.platform === "ios" && base.permissionGranted && !base.cloudLinked && base.enabled
      ? await readIosPushToken()
      : null;
  return {
    ...base,
    device:
      pushToken && bundleId
        ? {
            deviceId,
            label: Constants.deviceName?.trim() || "iPhone",
            platform: "ios",
            pushToken,
            bundleId,
            apsEnvironment: resolveApsEnvironment(Constants.expoConfig?.extra?.appVariant),
          }
        : null,
  };
}

const statusListeners = new Set<() => void>();
const liveActivityStatusListeners = new Set<() => void>();
let latestPushToStartToken: string | null = null;
const observedActivityIds = new Set<string>();
const observedUpdateTokens = new Map<string, string>();

async function readActiveLiveActivityTokens(): Promise<{
  readonly activityId: string | null;
  readonly updateToken: string | null;
}> {
  try {
    dismissEndedAgentLiveActivities();
  } catch {
    // Older binaries without dismissEnded can still read active instances.
  }
  let activities: ReturnType<typeof getAgentLiveActivities>;
  try {
    activities = getAgentLiveActivities();
  } catch {
    return { activityId: null, updateToken: null };
  }
  const active = selectAndDeduplicateLiveActivities(activities);
  if (!active) return { activityId: null, updateToken: null };
  const activityId = active.getId();
  if (!observedActivityIds.has(activityId)) {
    observedActivityIds.add(activityId);
    active.addPushTokenListener((event) => {
      const token = event.pushToken?.trim();
      if (!token) return;
      observedUpdateTokens.set(event.activityId, token);
      void refreshHostLiveActivityRegistration();
    });
  }
  const token = await active.getPushToken().catch(() => null);
  const trimmed = token?.trim() || observedUpdateTokens.get(activityId) || null;
  if (trimmed) observedUpdateTokens.set(activityId, trimmed);
  return { activityId, updateToken: trimmed };
}

function endDirectLocalLiveActivities(): void {
  try {
    dismissEndedAgentLiveActivities();
    for (const activity of getAgentLiveActivities()) {
      void activity.end("immediate").catch(() => undefined);
    }
  } catch {
    // Best-effort cleanup when Live Activities are turned off.
  }
}

async function readLiveActivityContext(): Promise<HostLiveActivityContext> {
  const [preferences, deviceId] = await Promise.all([
    loadPreferences().catch(() => null),
    loadOrCreateAgentAwarenessDeviceId(),
  ]);
  const cloudLinked = isAgentAwarenessCloudLinked();
  const enabled = preferences?.liveActivitiesEnabled !== false;
  const supportsPush = supportsAgentAwarenessPush();
  const bundleId = Constants.expoConfig?.ios?.bundleIdentifier?.trim();
  const environmentIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  if (Platform.OS === "ios" && !cloudLinked && !enabled) {
    endDirectLocalLiveActivities();
  }
  const active =
    Platform.OS === "ios" && supportsPush && !cloudLinked && enabled
      ? await readActiveLiveActivityTokens()
      : { activityId: null, updateToken: null };
  return {
    platform: Platform.OS,
    supportsPush,
    cloudLinked,
    enabled,
    environmentIds,
    payload: bundleId
      ? {
          deviceId,
          bundleId,
          apsEnvironment: resolveApsEnvironment(Constants.expoConfig?.extra?.appVariant),
          enabled: !cloudLinked && enabled,
          ...(latestPushToStartToken ? { pushToStartToken: latestPushToStartToken } : {}),
          activityId: active.activityId,
          updateToken: active.updateToken,
        }
      : null,
  };
}

const hostPush = makeHostPushSync({
  readContext,
  register: (environmentId, input) =>
    runtime.runPromise(registerHostPushDevice.run(appAtomRegistry, { environmentId, input })),
  unregister: (environmentId, deviceId) =>
    runtime.runPromise(
      unregisterHostPushDevice.run(appAtomRegistry, { environmentId, input: { deviceId } }),
    ),
  onStatusChange: () => {
    for (const listener of statusListeners) listener();
  },
});

const hostLiveActivity = makeHostLiveActivitySync({
  readContext: readLiveActivityContext,
  register: (environmentId, input) =>
    runtime.runPromise(registerHostLiveActivity.run(appAtomRegistry, { environmentId, input })),
  onGatewayConfig: (config, payload) => {
    if (config === null) {
      clearAgentLiveActivityDirectReporter();
      return;
    }
    configureAgentLiveActivityDirectReporter({
      url: config.liveActivityDevicesUrl,
      bearerToken: config.bearerToken,
      deviceId: payload.deviceId,
      bundleId: payload.bundleId,
      apsEnvironment: payload.apsEnvironment,
    });
  },
  onStatusChange: () => {
    for (const listener of liveActivityStatusListeners) listener();
  },
});

export function refreshHostPushRegistration(): Promise<void> {
  return hostPush.sync().catch((error: unknown) => {
    if (__DEV__) console.warn("[agent-awareness] host push registration failed", error);
  });
}

export function refreshHostLiveActivityRegistration(): Promise<void> {
  return hostLiveActivity.sync().catch((error: unknown) => {
    if (__DEV__) console.warn("[agent-awareness] host live activity registration failed", error);
  });
}

export function getHostPushStatuses(): ReadonlyMap<EnvironmentId, HostPushStatus> {
  return hostPush.statuses();
}

export function subscribeHostPushStatuses(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function getHostLiveActivityStatuses(): ReadonlyMap<EnvironmentId, HostPushStatus> {
  return hostLiveActivity.statuses();
}

export function subscribeHostLiveActivityStatuses(listener: () => void): () => void {
  liveActivityStatusListeners.add(listener);
  return () => {
    liveActivityStatusListeners.delete(listener);
  };
}

/** Registers on launch, on each host (re)connect, token rotation, foreground and account change. */
export function installHostPushRegistration(): () => void {
  if (Platform.OS !== "ios") return () => {};
  const refresh = () => {
    void refreshHostPushRegistration();
    void refreshHostLiveActivityRegistration();
  };
  setDirectLiveActivityHooks({
    isHostReady: (environmentId) => hostLiveActivity.statuses().get(environmentId) === "registered",
    onActivityArmed: () => {
      void refreshHostLiveActivityRegistration();
    },
  });
  const subscriptions = [
    appAtomRegistry.subscribe(connectedEnvironmentIdsAtom, refresh, { immediate: true }),
    appAtomRegistry.subscribe(mobilePreferencesAtom, refresh),
    subscribeAgentAwarenessRegistrationStatus(refresh),
    addAgentLiveActivityPushToStartTokenListener((token) => {
      latestPushToStartToken = token;
      void refreshHostLiveActivityRegistration();
    }),
  ];
  const tokenSubscription = Notifications.addPushTokenListener(refresh);
  const appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state === "active") refresh();
  });
  return () => {
    setDirectLiveActivityHooks(null);
    for (const unsubscribe of subscriptions) unsubscribe();
    tokenSubscription.remove();
    appStateSubscription.remove();
  };
}
