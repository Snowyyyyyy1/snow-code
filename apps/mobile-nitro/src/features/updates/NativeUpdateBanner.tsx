import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  dismissNativeAppUpdate,
  dismissedNativeUpdateVersionAtom,
  nativeAppUpdateAtom,
} from "./nativeAppUpdate.ts";

export function NativeUpdateBanner(props: {
  readonly alwaysShowWhenDismissed?: boolean;
  readonly insetHorizontal?: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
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
    ? m(msg`Update required (${{ version: update.latestVersion }})`)
    : m(msg`New app version available (${{ version: update.latestVersion }})`);

  const description =
    update.reason === "min-version"
      ? m(
          msg`This installed version (${{ version: update.currentVersion }}) is below the minimum supported release. Install the latest app package to continue receiving updates.`,
        )
      : update.reason === "runtime-incompatible"
        ? m(
            msg(
              "Your installed app binary has an older native runtime and can no longer receive over-the-air updates. Install the latest package.",
            ),
          )
        : m(msg`A newer native build (${{ version: update.latestVersion }}) is ready to install.`);

  const card = (
    <View
      layout={{ padding: 16, gap: 10, borderWidth: 1 }}
      style={{
        background: theme.card,
        borderColor: theme.border,
        cornerRadius: 16,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="arrow.down.circle" size={18} color={theme.primary} />
        <Text fontSize={15} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
          {title}
        </Text>
      </View>
      <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
        {description}
      </Text>
      {update.notes ? (
        <Text fontSize={12} color={theme.muted} numberOfLines={0}>
          {update.notes}
        </Text>
      ) : null}
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 10, paddingTop: 2 }}>
        {update.downloadUrl ? (
          <Button
            label={m(msg("Download update"))}
            tone="primary"
            compact
            onPress={() => {
              if (update.downloadUrl) openUrl(update.downloadUrl);
            }}
          />
        ) : null}
        {!update.required && !props.alwaysShowWhenDismissed ? (
          <Button
            label={m(msg("Later"))}
            tone="text"
            compact
            onPress={() => dismissNativeAppUpdate(update.latestVersion)}
          />
        ) : null}
      </View>
    </View>
  );

  return props.insetHorizontal ? (
    <View layout={{ paddingLeft: 16, paddingRight: 16 }}>{card}</View>
  ) : (
    card
  );
}
