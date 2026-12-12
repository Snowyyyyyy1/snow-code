import {
  GITLAB_WEBHOOK_PRESET,
  isWebhookDedupeTemplate,
  scheduledTaskThreadMode,
} from "@t3tools/contracts";
import type {
  BotId,
  ModelSelection,
  ServerConfig,
  ProjectId,
  RuntimeMode,
  ScheduledTask,
  ScheduledTaskThreadMode,
  ScheduledTaskUpsertSchedule,
  ScheduledTaskWebhookSignature,
  ThreadId,
} from "@t3tools/contracts";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import {
  cronScheduleFromFields,
  DEFAULT_CRON_EXPRESSION,
} from "@t3tools/client-runtime/scheduled-task-cron";
import {
  DEFAULT_WEBHOOK_PROMPT,
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  webhookFilterDrafts,
  webhookFilterDraftsChanged,
  type WebhookFilterDraft,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";
import {
  buildModelOptions,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
} from "../../lib/modelOptions";

export function scheduledTaskDefaultModel(
  config: ServerConfig | null,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
): ModelSelection | null {
  const settings = config?.settings ?? DEFAULT_SERVER_SETTINGS;
  const configured = resolveProjectSettings(settings, project?.id ?? null, project).settings
    .defaultModelSelection;
  const projectDefaultSelection =
    resolveDefaultableModelSelection(config, configured, project?.id ?? null) ??
    resolveDefaultableModelSelection(config, settings.defaultModelSelection, project?.id ?? null);
  return resolveNewTaskModelSelection({
    draftSelection: null,
    projectDefaultSelection,
    stickySelection: null,
    modelOptions: buildModelOptions(
      config,
      projectDefaultSelection,
      undefined,
      project?.id ?? null,
    ),
  });
}

export type ScheduleDraft = {
  readonly mode: "fixed_time" | "once" | "interval" | "webhook" | "cron";
  /** Five fields, such as `0 9 * * 1-5`. */
  readonly cronExpression: string;
  /** IANA zone; empty runs in the server's zone. */
  readonly cronTimeZone: string;
  readonly timeOfDay: string;
  /** ISO time for a one-time run. Empty until the user picks the "Once" mode. */
  readonly runAt: string;
  readonly weekdays: ReadonlyArray<number>;
  readonly intervalMinutes: string;
  readonly signature: ScheduledTaskWebhookSignature | null;
  /** A new signing secret. Empty keeps the stored one. */
  readonly signatureSecret: string;
  readonly maxDeliveryAgeMinutes: string;
  readonly replayKey: string;
  readonly coalesceKey: string;
  readonly coalesceWindowSeconds: string;
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  /** The filter rows the form opened with. */
  readonly savedFilters: ReadonlyArray<WebhookFilterDraft>;
};

export const DEFAULT_SCHEDULE: ScheduleDraft = {
  mode: "fixed_time",
  timeOfDay: "09:00",
  runAt: "",
  weekdays: [1, 2, 3, 4, 5],
  intervalMinutes: "15",
  cronExpression: DEFAULT_CRON_EXPRESSION,
  cronTimeZone: "",
  signature: null,
  signatureSecret: "",
  maxDeliveryAgeMinutes: "",
  replayKey: "",
  coalesceKey: "",
  coalesceWindowSeconds: "",
  filters: [],
  savedFilters: [],
};

export function scheduleDraftForTask(task: Pick<ScheduledTask, "schedule">): ScheduleDraft {
  switch (task.schedule.type) {
    case "cron":
      return {
        ...DEFAULT_SCHEDULE,
        mode: "cron",
        cronExpression: task.schedule.expression,
        cronTimeZone: task.schedule.timeZone ?? "",
      };
    case "fixed_time":
      return {
        ...DEFAULT_SCHEDULE,
        timeOfDay: task.schedule.timeOfDay,
        weekdays: task.schedule.weekdays?.length
          ? [...new Set(task.schedule.weekdays)].sort((a, b) => a - b)
          : [0, 1, 2, 3, 4, 5, 6],
      };
    case "once":
      return { ...DEFAULT_SCHEDULE, mode: "once", runAt: task.schedule.runAt };
    case "interval":
      return {
        ...DEFAULT_SCHEDULE,
        mode: "interval",
        intervalMinutes: String(Math.max(1, task.schedule.everyMs / 60_000)),
      };
    case "webhook":
      return {
        ...DEFAULT_SCHEDULE,
        mode: "webhook",
        signature: task.schedule.signature,
        replayKey: task.schedule.dedupe?.replayKey ?? "",
        coalesceKey: task.schedule.dedupe?.coalesceKey ?? "",
        coalesceWindowSeconds:
          task.schedule.dedupe?.coalesceWindowSeconds === undefined
            ? ""
            : String(task.schedule.dedupe.coalesceWindowSeconds),
        maxDeliveryAgeMinutes:
          task.schedule.maxDeliveryAgeMinutes == null
            ? ""
            : String(task.schedule.maxDeliveryAgeMinutes),
        filters: webhookFilterDrafts(task.schedule.filters),
        savedFilters: webhookFilterDrafts(task.schedule.filters),
      };
  }
}

export function parseIntervalMinutes(value: string): number {
  return Number(value.trim().replace(",", "."));
}

export function scheduleFromDraft(draft: ScheduleDraft): ScheduledTaskUpsertSchedule | null {
  if (draft.mode === "cron")
    return cronScheduleFromFields({
      expression: draft.cronExpression,
      timeZone: draft.cronTimeZone,
    });
  if (draft.mode === "webhook") {
    const maxDeliveryAgeMinutes = parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes);
    if (maxDeliveryAgeMinutes === undefined) return null;
    const replayKey = draft.replayKey.trim();
    const coalesceKey = draft.coalesceKey.trim();
    if ([replayKey, coalesceKey].some((key) => key && !isWebhookDedupeTemplate(key))) return null;
    const coalesceWindowSeconds = draft.coalesceWindowSeconds?.trim()
      ? Number(draft.coalesceWindowSeconds)
      : undefined;
    if (
      coalesceWindowSeconds !== undefined &&
      (!Number.isInteger(coalesceWindowSeconds) ||
        coalesceWindowSeconds < 10 ||
        coalesceWindowSeconds > 3600)
    )
      return null;
    const parsedFilters = parseWebhookFilterDrafts(draft.filters);
    if (!("filters" in parsedFilters)) return null;
    const secret = draft.signatureSecret.trim();
    return {
      type: "webhook",
      // Without a new secret the server keeps the stored one.
      signature:
        draft.signature === null
          ? null
          : {
              header: draft.signature.header,
              encoding: draft.signature.encoding,
              prefix: draft.signature.prefix,
              ...(secret ? { secret } : {}),
            },
      maxDeliveryAgeMinutes,
      ...(replayKey || coalesceKey || coalesceWindowSeconds !== undefined
        ? {
            dedupe: {
              ...(replayKey ? { replayKey } : {}),
              ...(coalesceKey ? { coalesceKey } : {}),
              ...(coalesceWindowSeconds === undefined ? {} : { coalesceWindowSeconds }),
            },
          }
        : { dedupe: {} }),
      // Only edited filters are sent; the server keeps the stored ones otherwise.
      ...(webhookFilterDraftsChanged(draft.savedFilters, draft.filters)
        ? { filters: parsedFilters.filters }
        : {}),
    };
  }
  if (draft.mode === "once") {
    const runAt = new Date(draft.runAt);
    return Number.isNaN(runAt.getTime()) ? null : { type: "once", runAt: runAt.toISOString() };
  }
  if (draft.mode === "interval") {
    const minutes = parseIntervalMinutes(draft.intervalMinutes);
    const everyMs = Math.round(minutes * 60_000);
    return minutes >= 1 && Number.isSafeInteger(everyMs) ? { type: "interval", everyMs } : null;
  }
  const weekdays = [...new Set(draft.weekdays)].sort((a, b) => a - b);
  if (
    !/^([01]?\d|2[0-3]):[0-5]\d$/.test(draft.timeOfDay) ||
    weekdays.length === 0 ||
    weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
  ) {
    return null;
  }
  return {
    type: "fixed_time",
    timeOfDay: draft.timeOfDay,
    ...(weekdays.length === 7 ? {} : { weekdays }),
  };
}

type Workspace = "worktree" | "root" | "existing_worktree";
export type ScheduledTaskDraft = {
  readonly task: ScheduledTask | null;
  readonly title: string;
  readonly prompt: string;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly modelSelection: ModelSelection | null;
  readonly modelSelectionIsExplicit: boolean;
  readonly schedule: ScheduleDraft;
  readonly threadMode: ScheduledTaskThreadMode;
  readonly workspace: Workspace;
  readonly baseRef: string;
  readonly checkoutPath: string;
  readonly enabled: boolean;
  readonly startFromOrigin: boolean;
  readonly runtimeMode: RuntimeMode;
  /** The bot the task belongs to: new threads carry its tag and use its model chain. */
  readonly botId: BotId | null;
  readonly gateScript: string;
};

function draftSignature(draft: ScheduledTaskDraft): string {
  return JSON.stringify([
    draft.title,
    draft.prompt,
    draft.projectId,
    draft.threadId,
    draft.modelSelection?.instanceId,
    draft.modelSelection?.model,
    [...(draft.modelSelection?.options ?? [])]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((option) => [option.id, option.value]),
    draft.schedule.mode,
    draft.schedule.timeOfDay,
    draft.schedule.runAt,
    [...draft.schedule.weekdays].sort((a, b) => a - b),
    draft.schedule.intervalMinutes,
    draft.schedule.cronExpression,
    draft.schedule.cronTimeZone,
    draft.schedule.signature,
    draft.schedule.signatureSecret,
    draft.schedule.maxDeliveryAgeMinutes,
    draft.schedule.replayKey,
    draft.schedule.coalesceKey,
    draft.schedule.coalesceWindowSeconds,
    draft.schedule.filters.map(({ path, op, value }) => [path, op, value]),
    draft.threadMode,
    draft.workspace,
    draft.baseRef,
    draft.checkoutPath,
    draft.enabled,
    draft.startFromOrigin,
    draft.runtimeMode,
    draft.botId,
    draft.gateScript,
  ]);
}

export function hasScheduledTaskDraftChanges(
  initial: ScheduledTaskDraft,
  current: ScheduledTaskDraft,
): boolean {
  return draftSignature(initial) !== draftSignature(current);
}

/** Leaves the thread but keeps the mode. Matches MCP: new threads stay out of the shared checkout. */
export function unbindDraftFromThread(draft: ScheduledTaskDraft): ScheduledTaskDraft {
  if (draft.threadId === null) return draft;
  return {
    ...draft,
    threadId: null,
    ...(draft.workspace === "root"
      ? { workspace: "worktree" as const, startFromOrigin: true }
      : {}),
  };
}

function workspaceDraft(strategy: ScheduledTask["workspaceStrategy"]) {
  return {
    workspace: strategy.type,
    baseRef: strategy.type === "worktree" ? strategy.baseRef : "",
    checkoutPath: strategy.type === "existing_worktree" ? strategy.worktreePath : "",
    startFromOrigin: strategy.type === "worktree" ? (strategy.startFromOrigin ?? false) : true,
  } satisfies Partial<ScheduledTaskDraft>;
}

/** Back in the task's own project, its saved thread and workspace return; a read-only picker can't offer them. */
export function changeDraftProject(
  draft: ScheduledTaskDraft,
  projectId: ProjectId,
): ScheduledTaskDraft {
  if (projectId === draft.projectId) return draft;
  const saved = draft.task;
  if (saved && projectId === saved.projectId) {
    const restored = {
      ...draft,
      ...workspaceDraft(saved.workspaceStrategy),
      projectId,
      threadId: saved.threadId,
    };
    return draft.threadMode === "new_thread" ? unbindDraftFromThread(restored) : restored;
  }
  return { ...unbindDraftFromThread(draft), projectId, baseRef: "", checkoutPath: "" };
}

export function createDraft(
  projectId: ProjectId | null,
  modelSelection: ModelSelection | null,
): ScheduledTaskDraft {
  return {
    task: null,
    title: "",
    prompt: "",
    projectId,
    threadId: null,
    modelSelection,
    modelSelectionIsExplicit: false,
    schedule: DEFAULT_SCHEDULE,
    threadMode: "new_thread",
    workspace: "worktree",
    baseRef: "",
    checkoutPath: "",
    enabled: true,
    startFromOrigin: true,
    runtimeMode: "full-access",
    botId: null,
    gateScript: "",
  };
}

export function editDraft(task: ScheduledTask): ScheduledTaskDraft {
  return {
    task,
    title: task.title,
    prompt: task.prompt,
    projectId: task.projectId,
    threadId: task.threadId,
    modelSelection: task.modelSelection,
    modelSelectionIsExplicit: true,
    schedule: scheduleDraftForTask(task),
    threadMode: scheduledTaskThreadMode(task),
    ...workspaceDraft(task.workspaceStrategy),
    enabled: task.enabled,
    runtimeMode: task.runtimeMode,
    botId: task.botId ?? null,
    gateScript: task.gateScript ?? "",
  };
}

const sameSignature = (
  left: ScheduledTaskWebhookSignature | null,
  right: ScheduledTaskWebhookSignature | null,
) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.header === right.header &&
    left.encoding === right.encoding &&
    left.prefix === right.prefix);

/**
 * True once this form changed the opened task's signature or secret. Until then a save sends
 * the live task's signature, so an edit made on another client survives.
 */
export function webhookSignatureEdited(draft: ScheduledTaskDraft): boolean {
  const saved = draft.task?.schedule.type === "webhook" ? draft.task.schedule.signature : null;
  return (
    draft.schedule.signatureSecret.trim() !== "" || !sameSignature(draft.schedule.signature, saved)
  );
}

export const GITLAB_WEBHOOK_SIGNATURE: ScheduledTaskWebhookSignature =
  GITLAB_WEBHOOK_PRESET.signature;

export function isGitLabWebhookSignature(signature: ScheduledTaskWebhookSignature | null): boolean {
  return sameSignature(signature, GITLAB_WEBHOOK_SIGNATURE);
}

/** GitLab's token header, its merge request and issue filters, and its prompt over a default one. */
export function applyGitLabWebhookPreset(draft: ScheduledTaskDraft): ScheduledTaskDraft {
  const promptIsDefault = !draft.prompt.trim() || draft.prompt === DEFAULT_WEBHOOK_PROMPT;
  return {
    ...draft,
    prompt: promptIsDefault ? GITLAB_WEBHOOK_PRESET.prompt : draft.prompt,
    schedule: {
      ...draft.schedule,
      signature: GITLAB_WEBHOOK_SIGNATURE,
      filters: webhookFilterDrafts(GITLAB_WEBHOOK_PRESET.filters),
    },
  };
}
