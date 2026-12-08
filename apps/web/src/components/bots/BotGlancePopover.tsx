import type { Bot, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ActivityIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  ExternalLinkIcon,
  MonitorIcon,
} from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironment, useEnvironmentMachines } from "../../state/environments";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { cn } from "~/lib/utils";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { PULL_REQUEST_STATE_PRESENTATION } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { deriveBotGlanceSnapshot } from "./botGlance.logic";

const MAX_VISIBLE_THREADS = 8;
const MAX_VISIBLE_OUTPUTS = 5;

export function BotGlancePopover({
  bot,
  threadRef,
  onOpenThread,
}: {
  readonly bot: Bot;
  readonly threadRef: ScopedThreadRef;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const environment = useEnvironment(threadRef.environmentId);
  const machines = useEnvironmentMachines();
  const shells = useQuietThreadShells();
  const snapshot = deriveBotGlanceSnapshot({
    shells,
    environmentId: threadRef.environmentId,
    botId: bot.id,
    mainThreadId: bot.mainThreadId,
  });

  const machineLabel =
    bot.home?.state === "moved" || bot.home?.state === "moving"
      ? bot.home.label
      : environment?.label;
  const machineKind = machines.get(threadRef.environmentId) ?? "server";
  const alertCount = snapshot.attentionCount + snapshot.failedCount;
  const hasIndicator = alertCount > 0 || snapshot.unreadCount > 0;
  const indicatorClass =
    snapshot.failedCount > 0
      ? "bg-destructive"
      : snapshot.attentionCount > 0
        ? "bg-warning"
        : "bg-info";
  const visibleThreads = snapshot.threads.slice(0, MAX_VISIBLE_THREADS);
  const visiblePullRequests = snapshot.pullRequests.slice(0, MAX_VISIBLE_OUTPUTS);
  const visibleRecentOutputs = snapshot.recentOutputs.slice(0, MAX_VISIBLE_OUTPUTS);

  const openChildThread = (threadId: ThreadId) => {
    setOpen(false);
    onOpenThread(threadId);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="ghost-muted"
                size="xs"
                data-testid="bot-glance-trigger"
                aria-label={gt`Bot glance for ${{ name: bot.displayName }}`}
              />
            }
          />
        }
        label={gt`Bot glance`}
      >
        <span className="relative inline-flex items-center">
          <ActivityIcon aria-hidden="true" className="size-3.5" />
          {hasIndicator ? (
            <span
              aria-hidden="true"
              data-testid="bot-glance-indicator"
              className={cn(
                "absolute -top-0.5 -right-0.5 size-1.5 rounded-full ring-2 ring-background",
                indicatorClass,
              )}
            />
          ) : null}
        </span>
        {snapshot.runningCount > 0 || alertCount > 0 ? (
          <span className="tabular-nums text-2xs">
            {alertCount > 0 ? alertCount : snapshot.runningCount}
          </span>
        ) : null}
      </SharedTooltipTrigger>

      <PopoverPopup width="md" align="end" padding="compact" data-testid="bot-glance-popover">
        <div className="flex flex-col gap-3">
          <div className="flex items-start justify-between gap-2 border-b border-border/60 pb-2">
            <div className="min-w-0 space-y-0.5">
              <p className="truncate text-xs font-semibold text-foreground">{bot.displayName}</p>
              <p className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                {machineLabel ? (
                  <>
                    <EnvironmentMachineIcon kind={machineKind} className="size-3 shrink-0" />
                    <span className="truncate">
                      {bot.home?.state === "moving"
                        ? gt`Moving to ${{ machine: machineLabel }}`
                        : gt`Running on ${{ machine: machineLabel }}`}
                    </span>
                  </>
                ) : (
                  <>
                    <MonitorIcon aria-hidden="true" className="size-3 shrink-0" />
                    <span>
                      <T>Running on this computer</T>
                    </span>
                  </>
                )}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {snapshot.runningCount > 0 ? (
                <Badge variant="outline" size="sm">
                  {gt`${plural(
                    { count: snapshot.runningCount },
                    {
                      one: part`${{ count: snapshot.runningCount }} running`,
                      other: part`${{ count: snapshot.runningCount }} running`,
                    },
                  )}`}
                </Badge>
              ) : null}
              {alertCount > 0 ? (
                <Badge variant={snapshot.failedCount > 0 ? "error" : "warning"} size="sm">
                  {gt`${plural(
                    { count: alertCount },
                    {
                      one: part`${{ count: alertCount }} needs attention`,
                      other: part`${{ count: alertCount }} need attention`,
                    },
                  )}`}
                </Badge>
              ) : null}
            </div>
          </div>

          <section className="space-y-1.5">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                <T>Recent dispatched threads</T>
              </h3>
              {snapshot.threads.length > 0 ? (
                <span className="text-2xs tabular-nums text-muted-foreground">
                  {snapshot.threads.length}
                </span>
              ) : null}
            </div>
            {visibleThreads.length === 0 ? (
              <p className="px-1 py-2 text-xs text-muted-foreground">
                <T>No dispatched threads yet.</T>
              </p>
            ) : (
              <div className="flex flex-col gap-0.5">
                {visibleThreads.map((entry) => {
                  const statusLabel =
                    entry.status === "running"
                      ? gt({ context: "live status of a dispatched thread" })`Running`
                      : entry.status === "needs_attention"
                        ? gt({
                            context: "live status of a dispatched thread",
                          })`Waiting for confirmation`
                        : entry.status === "failed"
                          ? gt({ context: "live status of a dispatched thread" })`Failed`
                          : gt({ context: "live status of a dispatched thread" })`Idle`;
                  const dotClass =
                    entry.status === "failed"
                      ? "bg-destructive"
                      : entry.status === "needs_attention"
                        ? "bg-warning"
                        : entry.unread
                          ? "bg-info"
                          : null;
                  return (
                    <button
                      key={entry.shell.id}
                      type="button"
                      data-testid="bot-glance-thread-row"
                      onClick={() => openChildThread(entry.shell.id)}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <span className="flex size-2 shrink-0 items-center justify-center">
                        {dotClass ? (
                          <span
                            aria-hidden="true"
                            className={cn("size-1.5 rounded-full", dotClass)}
                          />
                        ) : null}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-foreground">
                          {entry.shell.title}
                        </span>
                        <span
                          className={cn(
                            "block truncate text-2xs",
                            entry.status === "needs_attention"
                              ? "text-warning"
                              : entry.status === "failed"
                                ? "text-destructive"
                                : "text-muted-foreground",
                          )}
                        >
                          {statusLabel}
                          {" · "}
                          {formatDayAwareTimestamp(
                            entry.shell.updatedAt,
                            timestampFormat,
                            undefined,
                            undefined,
                            m,
                          )}
                        </span>
                      </span>
                      <ChevronRightIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-muted-foreground/70"
                      />
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <section className="space-y-1.5 border-t border-border/60 pt-2">
            <h3 className="px-1 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
              {visiblePullRequests.length > 0 ? <T>Linked pull requests</T> : <T>Recent outputs</T>}
            </h3>
            {visiblePullRequests.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {visiblePullRequests.map(({ link, threadId, threadTitle }) => {
                  const stateKey =
                    link.snapshot?.state === "merged"
                      ? "merged"
                      : link.snapshot?.state === "closed"
                        ? "closed"
                        : link.snapshot?.isDraft
                          ? "draft"
                          : "open";
                  const prPresentation = PULL_REQUEST_STATE_PRESENTATION[stateKey];
                  const PrIcon = prPresentation.Icon;
                  const stateLabel = m(prPresentation.label);
                  const label = link.snapshot?.title?.trim() || `#${link.number}`;
                  return (
                    <div
                      key={link.url}
                      data-testid="bot-glance-pr-row"
                      className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs hover:bg-accent/50"
                    >
                      <button
                        type="button"
                        onClick={() => openChildThread(threadId)}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:outline-hidden"
                      >
                        <PrIcon
                          aria-hidden="true"
                          className={cn("size-3.5 shrink-0", prPresentation.toneClassName)}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium text-foreground">
                            {label}
                          </span>
                          <span className="block truncate text-2xs text-muted-foreground">
                            <T>
                              #<Var>{link.number}</Var> · <Var>{stateLabel}</Var> ·{" "}
                              <Var>{threadTitle}</Var>
                            </T>
                          </span>
                        </span>
                      </button>
                      <a
                        href={link.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={gt`Open pull request #${{ number: link.number }}`}
                        className="rounded-sm p-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        <ExternalLinkIcon aria-hidden="true" className="size-3" />
                      </a>
                    </div>
                  );
                })}
              </div>
            ) : visibleRecentOutputs.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {visibleRecentOutputs.map((entry) => (
                  <button
                    key={entry.shell.id}
                    type="button"
                    data-testid="bot-glance-output-row"
                    onClick={() => openChildThread(entry.shell.id)}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-accent/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <CheckCircle2Icon
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {entry.shell.title}
                    </span>
                    <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                      {formatDayAwareTimestamp(
                        entry.shell.latestRun?.completedAt ?? entry.shell.updatedAt,
                        timestampFormat,
                        undefined,
                        undefined,
                        m,
                      )}
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="px-1 py-1.5 text-xs text-muted-foreground">
                <T>No linked pull requests or finished outputs yet.</T>
              </p>
            )}
          </section>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
