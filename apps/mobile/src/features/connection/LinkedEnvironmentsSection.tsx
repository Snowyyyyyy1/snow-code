import { useGT, plural, part } from "gt-react-native";
import { RegistryContext } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { AuthAccessReadScope, type EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Haptics from "expo-haptics";
import { useCallback, useContext, useState } from "react";
import { AppState, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useConnectLinkedEnvironment } from "../../state/linkedThread";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";

export function LinkedEnvironmentsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly unaddedOnly?: boolean;
  readonly manualRoute?: "ConnectionsNew" | "SettingsEnvironmentNew";
  readonly onConnected?: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const config = useEnvironmentServerConfig(props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const supported = canRead && offersLinkedEnvironments(config);
  const listAtom = supported
    ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} })
    : null;
  const links = useEnvironmentQuery(listAtom);
  const registry = useContext(RegistryContext);
  // Links change outside this client, and the shared list only revalidates when built, so
  // showing the screen and bringing the app back ask again.
  useFocusEffect(
    useCallback(() => {
      if (listAtom === null) return;
      const askAgain = () => {
        if (!registry.get(listAtom).waiting) registry.refresh(listAtom);
      };
      askAgain();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") askAgain();
      });
      return () => subscription.remove();
    }, [listAtom, registry]),
  );
  const [nowMs, setNowMs] = useState(Date.now);
  const hasLinks = supported && (links.data?.links.length ?? 0) > 0;
  useFocusEffect(
    useCallback(() => {
      if (!hasLinks) return;
      const updateNow = () => setNowMs(Date.now());
      updateNow();
      const timer = setInterval(updateNow, 60_000);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") updateNow();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, [hasLinks]),
  );
  if (!supported || links.error || !links.data || links.data.links.length === 0) return null;
  const savedEnvironmentIds = new Set(environments.map((environment) => environment.environmentId));
  const visibleLinks = props.unaddedOnly
    ? links.data.links.filter((link) => !savedEnvironmentIds.has(link.environmentId))
    : links.data.links;
  if (visibleLinks.length === 0) return null;
  const now = DateTime.makeUnsafe(nowMs);
  return (
    <View className="mt-5 gap-3">
      <SettingsSection title={gt`Linked from ${{ environment: props.environmentLabel }}`}>
        {visibleLinks.map((link) => (
          <LinkedEnvironmentRow
            key={link.environmentId}
            viaEnvironmentId={props.environmentId}
            link={link}
            now={now}
            alreadyAdded={savedEnvironmentIds.has(link.environmentId)}
            manualRoute={props.manualRoute ?? "ConnectionsNew"}
            {...(props.onConnected === undefined ? {} : { onConnected: props.onConnected })}
          />
        ))}
      </SettingsSection>
    </View>
  );
}

function LinkedEnvironmentRow(props: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly link: PeerLinkSummary;
  readonly now: DateTime.Utc;
  readonly alreadyAdded: boolean;
  readonly manualRoute: "ConnectionsNew" | "SettingsEnvironmentNew";
  readonly onConnected?: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { state, connect } = useConnectLinkedEnvironment({
    viaEnvironmentId: props.viaEnvironmentId,
    environmentId: props.link.environmentId,
    label: props.link.label,
  });
  const health = peerLinkHealth(props.link, props.now);
  const healthStatus =
    health.kind === "expired"
      ? gt`Expired. Link it again with a new pairing code.`
      : health.kind === "unreachable"
        ? (health.detail ?? gt`Not answering right now.`)
        : health.kind === "failing"
          ? health.detail
          : health.expiresInDays !== null
            ? gt`${plural(
                { count: health.expiresInDays },
                {
                  one: part`Expires in ${{ count: health.expiresInDays }} day`,
                  other: part`Expires in ${{ count: health.expiresInDays }} days`,
                },
              )}`
            : gt`Reachable`;
  const status =
    state.phase === "unreachable" ? gt`Can't reach ${{ environment: state.label }}` : healthStatus;
  const isDanger =
    state.phase === "unreachable" ||
    !(health.kind === "reachable" && health.expiresInDays === null);

  const handleConnect = async () => {
    const outcome = await connect();
    if (outcome.type === "connected") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      props.onConnected?.(props.link.environmentId);
      return;
    }
    if (outcome.type === "unreachable") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      return;
    }
    navigation.navigate(props.manualRoute, { linked: props.link.environmentId });
  };

  return (
    <View className="flex-row items-center justify-between gap-3 p-4">
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-base font-t3-bold text-foreground">{props.link.label}</Text>
        <Text
          className={isDanger ? "text-xs text-danger-foreground" : "text-xs text-foreground-muted"}
          numberOfLines={2}
        >
          {status}
        </Text>
      </View>
      {props.alreadyAdded ? (
        <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Connected`}</Text>
      ) : health.kind === "expired" ? null : (
        <Button
          label={gt`Connect`}
          accessibilityLabel={gt`Connect to ${{ environment: props.link.label }}`}
          tone="secondary"
          size="compact"
          loading={state.phase === "connecting"}
          onPress={() => {
            void handleConnect();
          }}
        />
      )}
    </View>
  );
}
