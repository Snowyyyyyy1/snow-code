import type { Bot, BotId, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { use } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { HeaderItemsWidthContext } from "../../native/header-items-width";
import { useBotActivity, useEnvironmentBots } from "../../state/bots";
import { BotAvatar } from "./BotAvatar";

const TITLE_AVATAR_SIZE = 28;
const BUTTON_AVATAR_SIZE = 32;
/** The smallest tap target Apple's guidelines allow. */
const MIN_TAP_TARGET = 44;

type BotHeaderProps = {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly onOpen: (bot: Bot) => void;
};

function useHeaderBot(props: BotHeaderProps) {
  const bot = useEnvironmentBots(props.environmentId)?.find(
    (candidate) => candidate.id === props.botId,
  );
  const activity = useBotActivity(props.environmentId, props.botId);
  return { bot, activity };
}

/**
 * Android: a bot main thread's title, the bot's avatar and name over the thread's status line.
 * Tapping it opens the bot's settings, as the chat header opens the inspector on the web.
 */
export function BotThreadHeaderTitle(props: BotHeaderProps & { readonly subtitle: string }) {
  const gt = useGT();
  const { width } = useWindowDimensions();
  const itemsWidth = use(HeaderItemsWidthContext) ?? 160;
  const { bot, activity } = useHeaderBot(props);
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
        size={TITLE_AVATAR_SIZE}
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

/**
 * iOS: the bot's avatar beside Back, opening its settings. UIKit hides a title that the bar's
 * buttons crowd out, so the way in sits in the bar's items, where it always shows.
 */
export function BotThreadHeaderAvatar(props: BotHeaderProps) {
  const gt = useGT();
  const { bot, activity } = useHeaderBot(props);
  if (!bot) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`${{ name: bot.displayName }} settings`}
      onPress={() => props.onOpen(bot)}
      className="items-center justify-center active:opacity-70"
      style={{ minWidth: MIN_TAP_TARGET, minHeight: MIN_TAP_TARGET }}
    >
      <BotAvatar
        avatar={bot.avatar}
        displayName={bot.displayName}
        environmentId={props.environmentId}
        botId={bot.id}
        activity={activity}
        size={BUTTON_AVATAR_SIZE}
      />
    </Pressable>
  );
}
