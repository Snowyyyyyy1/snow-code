import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  isBotMemoryMaintenanceTask,
  type Bot,
  type EnvironmentId,
  type ScheduledTask,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { failureMessage } from "../settings/botsSettings.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { describeBotSchedule } from "./botInspector.logic";

function RoutineRow({
  environmentId,
  task,
  canToggle,
  canRunNow,
  onToggleEnabled,
  onRunNow,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly canToggle: boolean;
  readonly canRunNow: boolean;
  readonly onToggleEnabled: (enabled: boolean) => void;
  readonly onRunNow: () => void;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const lastRunRelative = useRelativeTimeState(task.lastRunAt);
  const lastRunLabel = lastRunRelative.status === "relative" ? lastRunRelative.label : null;
  const statusVariant =
    task.lastRunStatus === "failed"
      ? "error"
      : task.lastRunStatus === "running"
        ? "info"
        : task.lastRunStatus === "succeeded"
          ? "success"
          : "outline";

  return (
    <div
      className="space-y-2 rounded-lg border border-border/70 bg-card/40 p-2.5"
      data-testid={`bot-routine-row:${task.id}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="truncate text-xs font-medium text-foreground">{task.title}</p>
          <p className="truncate text-2xs text-muted-foreground">
            {describeBotSchedule(task.schedule, messages)}
          </p>
        </div>
        <Switch
          checked={task.enabled}
          disabled={!canToggle || task.blockedByPolicy !== undefined}
          aria-label={gt`Enable ${{ title: task.title }}`}
          onCheckedChange={onToggleEnabled}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
          <Badge variant={statusVariant} size="sm">
            {task.lastRunStatus === "running" ? (
              <T>Running</T>
            ) : task.lastRunStatus === "succeeded" ? (
              <T>Succeeded</T>
            ) : task.lastRunStatus === "failed" ? (
              <T>Failed</T>
            ) : (
              <T>Never run</T>
            )}
          </Badge>
          {lastRunLabel ? <span>{lastRunLabel}</span> : null}
        </div>
        <div className="flex items-center gap-1">
          {task.threadId !== null ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() => onOpenThread(scopeThreadRef(environmentId, task.threadId!))}
            >
              <ExternalLinkIcon className="size-3" />
              <T>Thread</T>
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!canRunNow || task.blockedByPolicy !== undefined}
            aria-label={gt`Run ${{ title: task.title }} now`}
            onClick={onRunNow}
          >
            <PlayIcon className="size-3" />
            <T>Run now</T>
          </Button>
        </div>
      </div>

      {task.lastRunError ? (
        <p className="line-clamp-2 text-2xs text-destructive">{task.lastRunError}</p>
      ) : null}
    </div>
  );
}

export function BotInspectorRoutinesView({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const canToggle = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(environmentId),
  );
  const canRunNow = useAtomValue(
    serverEnvironment.runScheduledTaskNow.permissionAtom(environmentId),
  );
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled);
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow);
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);

  const botTasks = (tasksQuery.data?.tasks ?? []).filter(
    (task) => task.botId === bot.id && !isBotMemoryMaintenanceTask(task),
  );

  const handleToggle = async (task: ScheduledTask, enabled: boolean) => {
    const outcome = await setEnabled({
      environmentId,
      input: { id: task.id, enabled },
    });
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update schedule`,
          description: failureMessage(outcome),
        }),
      );
    }
  };

  const handleRunNow = async (task: ScheduledTask) => {
    setRunningTaskId(task.id);
    const outcome = await runNow({
      environmentId,
      input: { id: task.id },
    });
    setRunningTaskId(null);
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not start routine`,
          description: failureMessage(outcome),
        }),
      );
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Started "${{ title: task.title }}"`,
      }),
    );
  };

  return (
    <div className="space-y-3 p-3" data-testid="bot-inspector-routines">
      {tasksQuery.error ? (
        <p className="text-xs text-destructive">{tasksQuery.error}</p>
      ) : tasksQuery.data === undefined ? (
        <p className="text-xs text-muted-foreground">
          <T>Loading routines…</T>
        </p>
      ) : botTasks.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted-foreground">
          <T>No scheduled routines assigned to this bot yet.</T>
        </p>
      ) : (
        <div className="space-y-2">
          {botTasks.map((task) => (
            <RoutineRow
              key={task.id}
              environmentId={environmentId}
              task={task}
              canToggle={canToggle}
              canRunNow={canRunNow && runningTaskId !== task.id}
              onToggleEnabled={(enabled) => void handleToggle(task, enabled)}
              onRunNow={() => void handleRunNow(task)}
              onOpenThread={(targetRef) => {
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(targetRef),
                });
              }}
            />
          ))}
        </div>
      )}

      <div className="pt-1">
        <Link
          to="/settings/scheduled-tasks"
          search={{ machine: environmentId }}
          className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          <ExternalLinkIcon className="size-3" />
          <T>Manage all schedules in Settings</T>
        </Link>
      </div>
    </div>
  );
}
