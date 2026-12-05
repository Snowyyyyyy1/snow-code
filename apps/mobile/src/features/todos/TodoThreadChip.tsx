import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed, snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import { todoThreadState } from "@t3tools/client-runtime/state/todoThread";
import { useGT, useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadListActions } from "../home/useThreadListActions";

const TONE = {
  "needs-you": "bg-warning/20 text-warning-foreground",
  working: "bg-primary/10 text-primary",
  snoozed: "bg-subtle text-foreground-muted",
  unread: "bg-primary/10 text-primary",
  done: "bg-subtle text-foreground-muted",
  idle: "bg-subtle text-foreground-muted",
} as const;

/** The linked thread's state on a to-do row; pressing it opens the thread, holding it triages. */
export function TodoThreadChip(props: {
  readonly shell: EnvironmentThreadShell;
  readonly now: string;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const state = todoThreadState(props.shell, { now: props.now });
  const label = {
    "needs-you": gt({ context: "a to-do's thread waits for the user" })`Needs you`,
    working: gt({ context: "a to-do's thread is running" })`Working`,
    snoozed: gt`Snoozed · ${{
      wake: snoozeWakeLabel(props.shell.snoozedUntil ?? "", { now: props.now }, messages),
    }}`,
    unread: gt({ context: "a to-do's thread finished and was not opened" })`Unread`,
    done: gt({ context: "a to-do's thread is settled" })`Done`,
    idle: gt({ context: "a to-do's linked thread" })`Thread`,
  }[state];
  const { settleThread, unsettleThread, unsnoozeThread } = useThreadListActions();
  const markUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  const shell = props.shell;
  const snoozed = effectiveSnoozed(shell, { now: props.now });
  const actions = [
    shell.settledOverride === "settled"
      ? { id: "unsettle", title: gt`Un-settle`, image: "arrow.uturn.backward.circle" }
      : { id: "settle", title: gt`Settle`, image: "checkmark.circle" },
    ...(snoozed ? [{ id: "unsnooze", title: gt`Wake`, image: "alarm" }] : []),
    ...(shell.latestRun?.completedAt != null && state !== "working"
      ? [{ id: "mark-unread", title: gt`Mark unread`, image: "envelope.badge" }]
      : []),
  ];
  return (
    <Menu
      shouldOpenOnLongPress
      title={shell.title}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "settle") void settleThread(shell);
        if (nativeEvent.event === "unsettle") void unsettleThread(shell);
        if (nativeEvent.event === "unsnooze") void unsnoozeThread(shell);
        if (nativeEvent.event === "mark-unread") {
          void markUnread({ environmentId: shell.environmentId, input: { threadId: shell.id } });
        }
      }}
    >
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={gt`Open thread ${{ title: props.shell.title }}: ${{ state: label }}`}
        hitSlop={6}
        onPress={props.onPress}
      >
        <Text numberOfLines={1} className={cn("max-w-24 rounded px-1 text-xs", TONE[state])}>
          {label}
        </Text>
      </Pressable>
    </Menu>
  );
}
