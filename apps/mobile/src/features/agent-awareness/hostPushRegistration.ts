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
import { makeHostPushSync, type HostPushContext, type HostPushStatus } from "./hostPushSync";
import { resolveApsEnvironment } from "./registrationPayload";
import {
  isAgentAwarenessCloudLinked,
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

export function refreshHostPushRegistration(): Promise<void> {
  return hostPush.sync().catch((error: unknown) => {
    if (__DEV__) console.warn("[agent-awareness] host push registration failed", error);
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

/** Registers on launch, on each host (re)connect, token rotation, foreground and account change. */
export function installHostPushRegistration(): () => void {
  if (Platform.OS !== "ios") return () => {};
  const refresh = () => void refreshHostPushRegistration();
  const subscriptions = [
    appAtomRegistry.subscribe(connectedEnvironmentIdsAtom, refresh, { immediate: true }),
    appAtomRegistry.subscribe(mobilePreferencesAtom, refresh),
    subscribeAgentAwarenessRegistrationStatus(refresh),
  ];
  const tokenSubscription = Notifications.addPushTokenListener(refresh);
  const appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state === "active") refresh();
  });
  return () => {
    for (const unsubscribe of subscriptions) unsubscribe();
    tokenSubscription.remove();
    appStateSubscription.remove();
  };
}
