import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { Linking, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import {
  dismissNativeAppUpdate,
  dismissedNativeUpdateVersionAtom,
  nativeAppUpdateAtom,
} from "./native-app-update";

export function NativeUpdateBanner(props: { readonly alwaysShowWhenDismissed?: boolean }) {
  const gt = useGT();
  const update = useAtomValue(nativeAppUpdateAtom);
  const dismissedVersion = useAtomValue(dismissedNativeUpdateVersionAtom);

  if (update === null) return null;
  if (
    !update.required &&
    !props.alwaysShowWhenDismissed &&
    dismissedVersion === update.latestVersion
  ) {
    return null;
  }

  const title = update.required
    ? gt`Update required (${{ version: update.latestVersion }})`
    : gt`New app version available (${{ version: update.latestVersion }})`;

  const description =
    update.reason === "min-version"
      ? gt`This installed version (${{ version: update.currentVersion }}) is below the minimum supported release. Install the latest app package to continue receiving updates.`
      : update.reason === "runtime-incompatible"
        ? gt`Your installed app binary has an older native runtime and can no longer receive over-the-air updates. Install the latest package.`
        : gt`A newer native build (${{ version: update.latestVersion }}) is ready to install.`;

  return (
    <View accessibilityRole="alert" className="gap-2 rounded-2xl border border-border bg-card p-4">
      <View className="flex-row items-center gap-2">
        <SymbolView
          name="arrow.down.circle"
          size={20}
          tintColorClassName="accent-icon"
          type="monochrome"
        />
        <Text className="flex-1 text-base font-semibold text-foreground">{title}</Text>
      </View>
      <Text className="text-sm text-foreground-muted">{description}</Text>
      {update.notes ? (
        <Text className="text-xs text-foreground-muted/80">{update.notes}</Text>
      ) : null}
      <View className="flex-row items-center gap-3 pt-1">
        {update.downloadUrl ? (
          <Pressable
            accessibilityRole="link"
            className="rounded-lg bg-foreground px-3.5 py-2"
            onPress={() => {
              if (update.downloadUrl) {
                void Linking.openURL(update.downloadUrl).catch(() => undefined);
              }
            }}
          >
            <Text className="text-sm font-medium text-background">{gt`Download update`}</Text>
          </Pressable>
        ) : null}
        {!update.required && !props.alwaysShowWhenDismissed ? (
          <Pressable
            accessibilityRole="button"
            className="px-2 py-2"
            onPress={() => dismissNativeAppUpdate(update.latestVersion)}
          >
            <Text className="text-sm text-foreground-muted">{gt`Later`}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
