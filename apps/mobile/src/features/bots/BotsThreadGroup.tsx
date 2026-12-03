import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useAllEnvironmentBots } from "../../state/bots";
import { BotAvatar } from "./BotAvatar";

/** Each bot opens its main thread. Renders nothing while no connected environment has a bot. */
export function BotsThreadGroup(props: {
  readonly pane: "screen" | "sidebar";
  readonly selectedThreadKey: string | null;
  readonly onOpenThread: (params: { environmentId: string; threadId: string }) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  const rows = useAllEnvironmentBots();
  if (rows.length === 0) return null;
  const sidebar = props.pane === "sidebar";
  const muted = sidebar ? "text-drawer-foreground-muted" : "text-foreground-tertiary";
  return (
    <View accessibilityRole="list" className={sidebar ? "px-1" : "px-3"}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Bots`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((current) => !current)}
        className="mb-1.5 mt-2 flex-row items-center gap-2.5 px-2 active:opacity-60"
      >
        <Text className={cn("text-xs font-t3-medium", muted)}>{gt`Bots`}</Text>
        <View className={cn("h-px flex-1", sidebar ? "bg-drawer-border" : "bg-border")} />
        <SymbolView
          name="chevron.down"
          size={10}
          tintColorClassName={
            sidebar ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
          }
          type="monochrome"
          style={{ transform: [{ rotate: expanded ? "180deg" : "0deg" }] }}
        />
      </Pressable>
      {expanded
        ? rows.map(({ environmentId, bot }) => {
            const threadId = bot.mainThreadId;
            const selected =
              threadId !== null &&
              scopedThreadKey(environmentId, threadId) === props.selectedThreadKey;
            return (
              <Pressable
                key={`${environmentId}:${bot.id}`}
                accessibilityRole="button"
                accessibilityLabel={bot.displayName}
                accessibilityState={{ disabled: threadId === null, selected }}
                disabled={threadId === null}
                onPress={() =>
                  threadId !== null &&
                  props.onOpenThread({
                    environmentId: String(environmentId),
                    threadId: String(threadId),
                  })
                }
                className={cn(
                  "min-h-10 flex-row items-center gap-2.5 rounded-xl px-2 py-1.5 active:opacity-70 disabled:opacity-50",
                  selected && "bg-thread-selected",
                )}
              >
                <BotAvatar avatar={bot.avatar} displayName={bot.displayName} size={24} />
                <Text
                  numberOfLines={1}
                  className={cn(
                    "min-w-0 flex-1 text-sm",
                    selected
                      ? "text-thread-selected-foreground"
                      : sidebar
                        ? "text-drawer-foreground"
                        : "text-foreground",
                  )}
                >
                  {bot.displayName}
                </Text>
              </Pressable>
            );
          })
        : null}
    </View>
  );
}
