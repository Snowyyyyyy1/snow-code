import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { Columns2Icon, MessagesSquareIcon } from "lucide-react";

import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { useRightPanelStore } from "../../rightPanelStore";
import { useBotDispatchedThreads, useThreadBot } from "../../state/bots";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";

type BotThreadBucket = "running" | "unread" | "completed";

function classifyBotThread(
  thread: EnvironmentThreadShell,
  lastVisitedAt: string | undefined,
): BotThreadBucket {
  if (
    threadRuntimeIsActive(thread.runtime) ||
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput
  ) {
    return "running";
  }
  if (hasUnseenCompletion({ ...thread, lastVisitedAt })) {
    return "unread";
  }
  return "completed";
}

function BotDispatchedThreadRow({
  parentRef,
  thread,
  bucket,
  onNavigate,
  onOpenBeside,
}: {
  readonly parentRef: ScopedThreadRef;
  readonly thread: EnvironmentThreadShell;
  readonly bucket: BotThreadBucket;
  readonly onNavigate: () => void;
  readonly onOpenBeside: () => void;
}) {
  const gt = useGT();
  const updatedRelative = useRelativeTimeState(thread.updatedAt);
  const updatedLabel = updatedRelative.status === "relative" ? updatedRelative.label : null;
  const needsAttention = thread.hasPendingApprovals || thread.hasPendingUserInput;
  const isRunning = threadRuntimeIsActive(thread.runtime);

  return (
    <div
      className="group flex items-center gap-2 rounded-lg border border-border/70 bg-card/40 px-2.5 py-2 transition-colors hover:border-border hover:bg-accent/40"
      data-testid={`bot-thread-row:${thread.id}`}
    >
      <button
        type="button"
        onClick={onNavigate}
        className="min-w-0 flex-1 cursor-pointer text-left focus-visible:outline-hidden"
      >
        <div className="flex items-center gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{thread.title}</span>
          {needsAttention ? (
            <Badge variant="warning" size="sm">
              <T>Needs attention</T>
            </Badge>
          ) : isRunning ? (
            <Badge variant="info" size="sm">
              <T>Running</T>
            </Badge>
          ) : bucket === "unread" ? (
            <Badge variant="success" size="sm">
              <T>Unread</T>
            </Badge>
          ) : null}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
          {thread.branch ? <span className="truncate font-mono">{thread.branch}</span> : null}
          {thread.branch && updatedLabel ? <span>·</span> : null}
          {updatedLabel ? <span>{updatedLabel}</span> : null}
        </div>
      </button>
      {parentRef.environmentId === thread.environmentId ? (
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Open ${{ title: thread.title }} beside`}
          onClick={onOpenBeside}
        >
          <Columns2Icon className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}

export function BotThreadsPanel({
  threadRef,
  environmentId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const bot = useThreadBot(threadRef);
  const threadLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const threads = useBotDispatchedThreads(
    environmentId,
    bot?.id ?? null,
    bot?.mainThreadId ?? null,
  );

  if (bot === null) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
        <T>This thread is not linked to a bot.</T>
      </div>
    );
  }

  const running: Array<EnvironmentThreadShell> = [];
  const unread: Array<EnvironmentThreadShell> = [];
  const completed: Array<EnvironmentThreadShell> = [];

  for (const thread of threads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      threadLastVisitedAtById[key],
    );
    const bucket = classifyBotThread(thread, lastVisitedAt);
    if (bucket === "running") running.push(thread);
    else if (bucket === "unread") unread.push(thread);
    else completed.push(thread);
  }

  const renderSection = (
    title: string,
    items: ReadonlyArray<EnvironmentThreadShell>,
    bucket: BotThreadBucket,
    testId: string,
  ) => {
    if (items.length === 0) return null;
    return (
      <section className="space-y-1.5" data-testid={testId}>
        <div className="flex items-center justify-between px-0.5">
          <h3 className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            {title}
          </h3>
          <span className="text-2xs text-muted-foreground">{items.length}</span>
        </div>
        <div className="space-y-1.5">
          {items.map((thread) => (
            <BotDispatchedThreadRow
              key={thread.id}
              parentRef={threadRef}
              thread={thread}
              bucket={bucket}
              onNavigate={() => {
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
                });
              }}
              onOpenBeside={() => {
                useRightPanelStore.getState().openThread(threadRef, thread.id);
              }}
            />
          ))}
        </div>
      </section>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="bot-threads-panel">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <MessagesSquareIcon className="size-3.5 text-muted-foreground" />
          <span className="text-xs font-semibold text-foreground">
            <T>
              Threads (<Var>{threads.length}</Var>)
            </T>
          </span>
        </div>
        {running.length > 0 ? (
          <Badge variant="info" size="sm">
            <T>
              <Var>{running.length}</Var> active
            </T>
          </Badge>
        ) : null}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        {threads.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-muted-foreground">
            <T>No dispatched threads for this bot yet.</T>
          </div>
        ) : (
          <div className="space-y-4 p-3">
            {renderSection(gt`Running`, running, "running", "bot-threads-running-group")}
            {renderSection(gt`Unread`, unread, "unread", "bot-threads-unread-group")}
            {renderSection(gt`Completed`, completed, "completed", "bot-threads-completed-group")}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}
