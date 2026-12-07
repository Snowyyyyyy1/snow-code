import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import { todoThreadState } from "@t3tools/client-runtime/state/todoThread";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { useThreadActionMenu } from "~/hooks/useThreadActionMenu";
import { cn } from "~/lib/utils";

const TONE = {
  "needs-you": "bg-amber-500/12 text-amber-700 dark:text-amber-300",
  working: "bg-sky-500/12 text-sky-700 dark:text-sky-300",
  snoozed: "bg-muted/70 text-muted-foreground",
  unread: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
  done: "bg-muted/70 text-muted-foreground",
  idle: "bg-muted/70 text-muted-foreground",
} as const;

/** The linked thread's state on a to-do row; it opens the thread, and its context menu is the sidebar's. */
export function TodoThreadChip(props: {
  readonly shell: EnvironmentThreadShell;
  readonly now: string;
  readonly onClick?: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const state = todoThreadState(props.shell, { now: props.now });
  const { openMenu } = useThreadActionMenu({
    threadRef: scopeThreadRef(props.shell.environmentId, props.shell.id),
    projectCwd: null,
    canShareWithGuest: false,
  });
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
    <Link
      to="/$environmentId/$threadId"
      params={{ environmentId: props.shell.environmentId, threadId: props.shell.id }}
      title={props.shell.title}
      {...(props.onClick === undefined ? {} : { onClick: props.onClick })}
      onContextMenu={(event) => {
        event.preventDefault();
        openMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
      }}
      aria-label={gt`Open thread ${{ title: props.shell.title }}: ${{ state: label }}`}
      className={cn(
        "inline-flex max-w-32 items-center gap-1 rounded-sm px-1 py-0.5 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        TONE[state],
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full bg-current",
          state === "idle" || state === "done" ? "opacity-50" : null,
        )}
      />
      <span className="truncate">{label}</span>
    </Link>
  );
}
