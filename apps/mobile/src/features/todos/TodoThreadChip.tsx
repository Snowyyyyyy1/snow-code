import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import { todoThreadState } from "@t3tools/client-runtime/state/todoThread";
import { useGT, useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

const TONE = {
  "needs-you": "bg-warning/20 text-warning-foreground",
  working: "bg-primary/10 text-primary",
  snoozed: "bg-subtle text-foreground-muted",
  unread: "bg-primary/10 text-primary",
  done: "bg-subtle text-foreground-muted",
  idle: "bg-subtle text-foreground-muted",
} as const;

/** The linked thread's state on a to-do row; pressing it opens the thread. */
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
  return (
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
  );
}
