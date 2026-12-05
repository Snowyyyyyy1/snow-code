/**
 * [INPUT]: depends on environment bot state, thread shells, relative-time formatting, and bot avatar state.
 * [OUTPUT]: exports BotsThreadGroup for the mobile thread list and sidebar.
 * [POS]: the mobile bot list entry; it summarizes each bot main thread and opens that thread.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { Bot, EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { relativeTime } from "../../lib/time";
import { useAllEnvironmentBots, useBotActivity } from "../../state/bots";
import { useThreadShell } from "../../state/entities";
import { BotAvatar, botAvatarStateLabel } from "./BotAvatar";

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
        ? rows.map(({ environmentId, bot }) => (
            <BotThreadRow
              key={`${environmentId}:${bot.id}`}
              environmentId={environmentId}
              bot={bot}
              sidebar={sidebar}
              selectedThreadKey={props.selectedThreadKey}
              onOpenThread={props.onOpenThread}
            />
          ))
        : null}
    </View>
  );
}

function BotThreadRow(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly sidebar: boolean;
  readonly selectedThreadKey: string | null;
  readonly onOpenThread: (params: { environmentId: string; threadId: string }) => void;
}) {
  const gt = useGT();
  const { environmentId, bot } = props;
  const activity = useBotActivity(environmentId, bot.id);
  const status = botAvatarStateLabel(gt, activity) ?? gt({ context: "agent status" })`Idle`;
  const threadId = bot.mainThreadId;
  const thread = useThreadShell(threadId === null ? null : scopeThreadRef(environmentId, threadId));
  const nowMs = useNowMinuteMs();
  const activityTimestamp = thread === null ? null : resolveThreadActivityTimestamp(thread);
  const latestMessage = thread?.source.latestVisibleMessage ?? null;
  const latestMessageAt =
    latestMessage === null ? null : DateTime.formatIso(latestMessage.updatedAt);
  const timestamp =
    thread === null
      ? null
      : latestMessageAt !== null &&
          Date.parse(latestMessageAt) > Date.parse(activityTimestamp ?? thread.createdAt)
        ? latestMessageAt
        : (activityTimestamp ?? thread.createdAt);
  const timeLabel = timestamp === null ? null : relativeTime(timestamp, nowMs);
  const preview = latestMessage?.text.replace(/\s+/g, " ").trim() || null;
  const detail =
    activity === "idle" ? (preview ?? status) : [status, preview].filter(Boolean).join(" · ");
  const selected =
    threadId !== null && scopedThreadKey(environmentId, threadId) === props.selectedThreadKey;
  const foreground = selected
    ? "text-thread-selected-foreground"
    : props.sidebar
      ? "text-drawer-foreground"
      : "text-foreground";
  const mutedForeground = selected
    ? "text-thread-selected-foreground/75"
    : props.sidebar
      ? "text-drawer-foreground-muted"
      : "text-foreground-tertiary";
  const statusForeground =
    activity === "failed"
      ? "text-danger-foreground"
      : activity === "needsApproval" || activity === "needsAnswer"
        ? "text-warning-foreground"
        : activity === "idle"
          ? mutedForeground
          : "text-primary";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[bot.displayName, detail, timeLabel].filter(Boolean).join(", ")}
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
        "min-h-[68px] flex-row items-center gap-3 rounded-xl px-2 py-2 active:opacity-70 disabled:opacity-50",
        selected && "bg-thread-selected",
      )}
    >
      <BotAvatar
        avatar={bot.avatar}
        displayName={bot.displayName}
        environmentId={environmentId}
        botId={bot.id}
        activity={activity}
        size={44}
        still
      />
      <View className="min-w-0 flex-1 gap-0.5">
        <View className="flex-row items-baseline gap-3">
          <Text
            numberOfLines={1}
            className={cn("min-w-0 flex-1 text-base font-t3-medium", foreground)}
          >
            {bot.displayName}
          </Text>
          {timeLabel === null ? null : (
            <Text className={cn("text-xs tabular-nums", mutedForeground)}>{timeLabel}</Text>
          )}
        </View>
        <Text numberOfLines={1} className={cn("text-[13px]", statusForeground)}>
          {detail}
        </Text>
      </View>
    </Pressable>
  );
}
