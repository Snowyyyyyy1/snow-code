import type { Bot, BotId, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { use } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { HeaderItemsWidthContext } from "../../native/header-items-width";
import { useBotActivity, useEnvironmentBots } from "../../state/bots";
import { BotAvatar } from "./BotAvatar";

const AVATAR_SIZE = 28;

/**
 * A bot main thread's title: the bot's avatar and name over the thread's status line. Tapping it
 * opens the bot's settings, as the chat header opens the inspector on the web. It reads the bot
 * itself because the native header redraws a custom title only when the bar's options change.
 */
export function BotThreadHeaderTitle(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly subtitle: string;
  readonly onOpen: (bot: Bot) => void;
}) {
  const gt = useGT();
  const { width } = useWindowDimensions();
  const itemsWidth = use(HeaderItemsWidthContext) ?? 160;
  const bot = useEnvironmentBots(props.environmentId)?.find(
    (candidate) => candidate.id === props.botId,
  );
  const activity = useBotActivity(props.environmentId, props.botId);
  if (!bot) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[bot.displayName, props.subtitle].filter(Boolean).join(", ")}
      accessibilityHint={gt`Opens the bot's settings`}
      hitSlop={8}
      onPress={() => props.onOpen(bot)}
      className="flex-row items-center gap-2 active:opacity-70"
      style={{ maxWidth: Math.max(0, width - itemsWidth) }}
    >
      <BotAvatar
        avatar={bot.avatar}
        displayName={bot.displayName}
        environmentId={props.environmentId}
        botId={bot.id}
        activity={activity}
        size={AVATAR_SIZE}
      />
      <View className="min-w-0 shrink">
        <Text textRole="body" className="font-t3-bold text-foreground" numberOfLines={1}>
          {bot.displayName}
        </Text>
        {props.subtitle ? (
          <Text textRole="caption" className="text-foreground-muted" numberOfLines={1}>
            {props.subtitle}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}
