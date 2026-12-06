import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import { useGT } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { Linking, Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { settleAsyncResult } from "@t3tools/client-runtime/state/runtime";
import {
  getHostPushStatuses,
  refreshHostPushRegistration,
  subscribeHostPushStatuses,
} from "../agent-awareness/hostPushRegistration";
import type { HostPushStatus } from "../agent-awareness/hostPushSync";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useEnvironmentPresentation } from "../../state/presentation";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

// Through the atom, so the registration listener sees the change and re-syncs the hosts.
const saveHostPushEnabled = (hostPushEnabled: boolean) =>
  runtime
    .runPromise(saveMobilePreferences.run(appAtomRegistry, { hostPushEnabled }))
    .catch(() => undefined);

const NO_STATUSES: ReadonlyMap<EnvironmentId, HostPushStatus> = new Map();

// Read on mount and on each return to the foreground, where the user may have changed it.
const notificationPermissionAtom = makePermissionStatusAtom<boolean | null>({
  label: "mobile:host-push-notification-permission",
  initial: null,
  read: () =>
    Notifications.getPermissionsAsync().then(
      (permissions) => permissions.granted,
      () => false,
    ),
});

function HostPushStatusRow(props: {
  readonly environmentId: EnvironmentId;
  readonly status: HostPushStatus;
}) {
  const gt = useGT();
  const { presentation } = useEnvironmentPresentation(props.environmentId);
  const value =
    props.status === "registered"
      ? gt`Ready`
      : props.status === "missing-credentials"
        ? gt`Push gateway not set up on this host`
        : gt`Host can't send push yet`;
  return (
    <SettingsRow
      icon="server.rack"
      label={presentation?.entry.target.label ?? props.environmentId}
      value={value}
    />
  );
}

/** Push without a T3 account: each paired host sends alerts for its own threads. */
export function SettingsHostPushSection() {
  const gt = useGT();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const permissionGranted = useAtomValue(notificationPermissionAtom);
  const setPermissionGranted = useAtomSet(notificationPermissionAtom);
  const statuses = useSyncExternalStore(
    subscribeHostPushStatuses,
    getHostPushStatuses,
    () => NO_STATUSES,
  );
  const enabled = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.hostPushEnabled !== false
    : true;

  if (Platform.OS !== "ios") return null;

  const enable = async () => {
    await saveHostPushEnabled(true);
    const result = await settleAsyncResult(() =>
      runtime.runPromiseExit(requestAgentNotificationPermission),
    );
    const granted = result._tag === "Success" && result.value.type === "granted";
    setPermissionGranted(granted);
    if (granted) {
      await refreshHostPushRegistration();
      return;
    }
    Dialog.alert(
      gt`Notifications are off`,
      gt`Allow notifications for ${{ product: "Snow Code" }} in system Settings to get alerts from your hosts.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
      ],
    );
  };

  return (
    <SettingsSection title={gt`Push from paired hosts`}>
      <SettingsSwitchRow
        icon="bell.badge"
        label={gt`Device Notifications`}
        subtitle={gt`Alerts when a thread finishes, needs approval or an answer, or a bot replies.`}
        disabled={permissionGranted === null}
        value={enabled && permissionGranted === true}
        onValueChange={(next) => {
          if (next) {
            void enable();
            return;
          }
          void saveHostPushEnabled(false);
        }}
      />
      {enabled && permissionGranted === true
        ? [...statuses].map(([environmentId, status]) => (
            <HostPushStatusRow key={environmentId} environmentId={environmentId} status={status} />
          ))
        : null}
    </SettingsSection>
  );
}
