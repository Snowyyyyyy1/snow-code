import type { BotActivity } from "@t3tools/client-runtime/bot-activity";
import {
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg, T, Var } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, Columns2Icon, LoaderCircleIcon } from "lucide-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";

export function activeBotWaitingThreads(
  dispatchedThreads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  return dispatchedThreads.filter(
    (thread) =>
      threadRuntimeIsActive(thread.runtime) ||
      thread.hasPendingApprovals ||
      thread.hasPendingUserInput,
  );
}

export function buildBotAwaitingRepliesBannerItem(
  input: {
    readonly consulting: boolean;
    readonly activeThreads: ReadonlyArray<EnvironmentThreadShell>;
    readonly expanded: boolean;
    readonly onToggleExpanded: () => void;
    readonly onOpenThreadsPane: () => void;
    readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
    readonly onOpenBeside: (threadId: ThreadId) => void;
  },
  resolve: MessageResolver = m,
): ComposerBannerStackItem | null {
  const { consulting, activeThreads, expanded } = input;
  if (!consulting && activeThreads.length === 0) return null;

  const count = activeThreads.length;
  return {
    id: "bot-awaiting-replies",
    variant: activeThreads.some(
      (thread) => thread.hasPendingApprovals || thread.hasPendingUserInput,
    )
      ? "info"
      : "default",
    group: "attention",
    icon: <LoaderCircleIcon className="size-3.5 text-info-foreground" />,
    title: (
      <span data-testid="bot-awaiting-replies-title">
        {consulting && count === 0 ? (
          <T>Consulting bots…</T>
        ) : (
          <T>
            Awaiting replies (<Var>{count}</Var>)
          </T>
        )}
      </span>
    ),
    actions: (
      <div className="flex items-center gap-1">
        {count > 0 ? (
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            aria-expanded={expanded}
            aria-label={
              expanded
                ? resolve(msg("Collapse awaiting replies"))
                : resolve(msg("Expand awaiting replies"))
            }
            onClick={input.onToggleExpanded}
          >
            {expanded ? (
              <ChevronDownIcon className="size-3" />
            ) : (
              <ChevronRightIcon className="size-3" />
            )}
            {expanded ? <T>Hide</T> : <T>Details</T>}
          </Button>
        ) : null}
        <Button type="button" size="xs" variant="ghost-muted" onClick={input.onOpenThreadsPane}>
          <T>Threads</T>
        </Button>
      </div>
    ),
    children:
      expanded && count > 0 ? (
        <div
          className="mt-1.5 space-y-1 border-t border-border/50 pt-1.5"
          data-testid="bot-awaiting-replies-list"
        >
          {activeThreads.map((thread) => (
            <div key={thread.id} className="flex items-center justify-between gap-2 text-xs">
              <div className="flex min-w-0 items-center gap-1.5">
                <InlineButton
                  tone="muted"
                  onClick={() => input.onOpenThread(thread.id, thread.environmentId)}
                >
                  <span className="truncate">{thread.title}</span>
                </InlineButton>
                {thread.hasPendingApprovals ? (
                  <Badge variant="warning" size="sm">
                    <T>Needs approval</T>
                  </Badge>
                ) : thread.hasPendingUserInput ? (
                  <Badge variant="warning" size="sm">
                    <T>Needs input</T>
                  </Badge>
                ) : (
                  <Badge variant="info" size="sm">
                    <T>Working</T>
                  </Badge>
                )}
              </div>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                aria-label={resolve(msg`Open ${{ title: thread.title }} beside`)}
                onClick={() => input.onOpenBeside(thread.id)}
              >
                <Columns2Icon className="size-3" />
              </Button>
            </div>
          ))}
        </div>
      ) : undefined,
  };
}

export function isBotConsulting(activity: BotActivity): boolean {
  return activity === "consulting";
}
