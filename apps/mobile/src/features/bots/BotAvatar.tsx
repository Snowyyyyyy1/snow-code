import type { Bot } from "@t3tools/contracts";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/** An emoji on its color. An image avatar shows the name's first letter until clients can load it. */
export function BotAvatar({
  avatar,
  displayName,
  size,
}: Pick<Bot, "avatar" | "displayName"> & { readonly size: number }) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="items-center justify-center rounded-full bg-subtle-strong"
      style={{
        width: size,
        height: size,
        ...(avatar.kind === "emoji" ? { backgroundColor: avatar.color } : {}),
      }}
    >
      <Text
        className="text-foreground"
        style={{ fontSize: Math.round(size * 0.55), lineHeight: Math.round(size * 0.7) }}
      >
        {avatar.kind === "emoji" ? avatar.emoji : displayName.slice(0, 1).toUpperCase()}
      </Text>
    </View>
  );
}
