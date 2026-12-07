import { useAtomValue } from "@effect/atom-react";
import {
  type BotMemoryDraft,
  botMemoryEntryFromDraft,
  botMemoryToDraft,
  emptyBotMemoryDraft,
} from "@t3tools/client-runtime/bots";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  BOT_MEMORY_TYPES,
  botMemoryMaintenanceTaskKind,
  type Bot,
  type BotMemoryEntry,
  type BotMemoryType,
  type EnvironmentId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { failureMessage } from "../settings/botsSettings.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  BOT_MEMORY_INDEX_MAX_BYTES,
  botMemoryEntryKey,
  botPromptFootprint,
  filterBotMemories,
  formatByteSize,
  groupBotMemories,
} from "./botInspector.logic";

const UNDO_DELETE_TIMEOUT_MS = 5_000;

const MEMORY_TYPE_LABELS: Record<BotMemoryType, string | Msg> = {
  user: msg({ context: "bot memory type: facts about the user" })`User`,
  feedback: msg({ context: "bot memory type: corrections and preferences" })`Feedback`,
  project: msg({ context: "bot memory type" })`Project`,
  reference: msg({ context: "bot memory type: pointers to outside resources" })`Reference`,
};

function MemoryForm({
  draft,
  saving,
  onChange,
  onSave,
  onCancel,
}: {
  readonly draft: BotMemoryDraft;
  readonly saving: boolean;
  readonly onChange: (next: BotMemoryDraft) => void;
  readonly onSave: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canSave =
    !saving &&
    draft.name.trim().length > 0 &&
    draft.description.trim().length > 0 &&
    !draft.name.includes("\n") &&
    !draft.description.includes("\n");

  return (
    <div
      className="space-y-2.5 rounded-lg border border-border bg-card/60 p-2.5"
      data-testid="bot-inspector-memory-form"
    >
      <div className="flex items-center gap-2">
        <div className="w-28 shrink-0">
          <Select
            value={draft.type}
            onValueChange={(value) => {
              if (
                value === "user" ||
                value === "feedback" ||
                value === "project" ||
                value === "reference"
              ) {
                onChange({ ...draft, type: value });
              }
            }}
          >
            <SelectTrigger size="sm" className="min-w-0" aria-label={gt`Memory category`}>
              <SelectValue>{messages(MEMORY_TYPE_LABELS[draft.type])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {BOT_MEMORY_TYPES.map((type) => (
                <SelectItem key={type} value={type}>
                  {messages(MEMORY_TYPE_LABELS[type])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <div className="min-w-0 flex-1">
          <Input
            size="sm"
            aria-label={gt`Memory title`}
            placeholder={gt`Title`}
            value={draft.name}
            onChange={(event) => onChange({ ...draft, name: event.target.value })}
          />
        </div>
      </div>
      <Input
        size="sm"
        aria-label={gt`Memory summary`}
        placeholder={gt`One-line summary shown in the index`}
        value={draft.description}
        onChange={(event) => onChange({ ...draft, description: event.target.value })}
      />
      <div className="space-y-1">
        <Label className="sr-only">
          <T>Content</T>
        </Label>
        <Textarea
          size="sm"
          rows={4}
          aria-label={gt`Memory content`}
          placeholder={gt`Details…`}
          value={draft.body}
          onChange={(event) => onChange({ ...draft, body: event.target.value })}
        />
      </div>
      <div className="flex items-center justify-end gap-1.5">
        <Button type="button" size="xs" variant="ghost-muted" disabled={saving} onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button type="button" size="xs" disabled={!canSave} onClick={onSave}>
          <T>Save</T>
        </Button>
      </div>
    </div>
  );
}

function MemoryRow({
  entry,
  canWrite,
  expanded,
  editing,
  saving,
  draft,
  onToggleExpand,
  onTogglePin,
  onStartEdit,
  onChangeDraft,
  onSaveEdit,
  onCancelEdit,
  onDelete,
}: {
  readonly entry: BotMemoryEntry;
  readonly canWrite: boolean;
  readonly expanded: boolean;
  readonly editing: boolean;
  readonly saving: boolean;
  readonly draft: BotMemoryDraft | null;
  readonly onToggleExpand: () => void;
  readonly onTogglePin: () => void;
  readonly onStartEdit: () => void;
  readonly onChangeDraft: (next: BotMemoryDraft) => void;
  readonly onSaveEdit: () => void;
  readonly onCancelEdit: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const updatedRelative = useRelativeTimeState(entry.updatedAt ?? null);
  const updatedLabel = updatedRelative.status === "relative" ? updatedRelative.label : null;
  const key = botMemoryEntryKey(entry);

  if (editing && draft !== null) {
    return (
      <MemoryForm
        draft={draft}
        saving={saving}
        onChange={onChangeDraft}
        onSave={onSaveEdit}
        onCancel={onCancelEdit}
      />
    );
  }

  return (
    <div
      className="rounded-lg border border-border/70 bg-card/40 transition-colors hover:border-border"
      data-testid={`bot-memory-row:${key}`}
    >
      <div className="flex items-start gap-1.5 px-2.5 py-2">
        <button
          type="button"
          onClick={onToggleExpand}
          aria-expanded={expanded}
          className="mt-0.5 flex min-w-0 flex-1 cursor-pointer items-start gap-1.5 text-left"
        >
          {expanded ? (
            <ChevronDownIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-xs font-medium text-foreground">{entry.name}</span>
              <Badge variant="outline" size="sm">
                {messages(MEMORY_TYPE_LABELS[entry.type])}
              </Badge>
            </div>
            <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{entry.description}</p>
          </div>
        </button>
        {canWrite ? (
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              disabled={saving}
              aria-label={entry.pinned === true ? gt`Unpin memory` : gt`Pin memory`}
              onClick={onTogglePin}
            >
              {entry.pinned === true ? (
                <PinOffIcon className="size-3" />
              ) : (
                <PinIcon className="size-3" />
              )}
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              disabled={saving}
              aria-label={gt`Edit memory`}
              onClick={onStartEdit}
            >
              <PencilIcon className="size-3" />
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              disabled={saving}
              aria-label={gt`Delete memory`}
              onClick={onDelete}
            >
              <Trash2Icon className="size-3" />
            </Button>
          </div>
        ) : null}
      </div>
      {expanded ? (
        <div className="space-y-1.5 border-t border-border/60 px-3 py-2">
          {entry.body.trim().length > 0 ? (
            <p className="whitespace-pre-wrap text-xs text-foreground/90">{entry.body}</p>
          ) : (
            <p className="text-xs italic text-muted-foreground">
              <T>No additional notes.</T>
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
            <span>{entry.source ? <T>Learned</T> : <T>Manual</T>}</span>
            {updatedLabel ? (
              <>
                <span>·</span>
                <span>{updatedLabel}</span>
              </>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function BotInspectorMemoriesView({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}) {
  const gt = useGT();
  const canWrite = useAtomValue(serverEnvironment.writeBotMemory.permissionAtom(environmentId));
  const memoriesQuery = useEnvironmentQuery(
    serverEnvironment.botMemories({ environmentId, input: { botId: bot.id } }),
  );
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const canToggleTasks = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(environmentId),
  );
  const canRunTasks = useAtomValue(
    serverEnvironment.runScheduledTaskNow.permissionAtom(environmentId),
  );
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled);
  const runTaskNow = useAtomCommand(serverEnvironment.runScheduledTaskNow);
  const writeMemory = useAtomCommand(serverEnvironment.writeBotMemory);
  const deleteMemory = useAtomCommand(serverEnvironment.deleteBotMemory);

  const [query, setQuery] = useState("");
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [creatingDraft, setCreatingDraft] = useState<BotMemoryDraft | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState<BotMemoryDraft | null>(null);
  const [pendingDeletes, setPendingDeletes] = useState<ReadonlySet<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [togglingMaintenance, setTogglingMaintenance] = useState(false);
  const [runningMaintenanceTaskId, setRunningMaintenanceTaskId] = useState<string | null>(null);
  const deleteTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending delete timers on unmount
  useEffect(() => {
    const timers = deleteTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const allEntries = memoriesQuery.data?.entries ?? [];
  const visibleEntries = allEntries.filter(
    (entry) => !pendingDeletes.has(botMemoryEntryKey(entry)),
  );
  const filteredEntries = filterBotMemories(visibleEntries, query);
  const { pinned, searchable } = groupBotMemories(filteredEntries);
  const footprint = botPromptFootprint(bot, visibleEntries);
  const maintenanceTasks = (tasksQuery.data?.tasks ?? []).filter(
    (task) => task.botId === bot.id && botMemoryMaintenanceTaskKind(task) !== null,
  );
  const reviewTask =
    maintenanceTasks.find((task) => botMemoryMaintenanceTaskKind(task) === "review") ?? null;
  const tidyTask =
    maintenanceTasks.find((task) => botMemoryMaintenanceTaskKind(task) === "tidy") ?? null;
  const autoOrganizeEnabled = maintenanceTasks.some((task) => task.enabled);
  const autoOrganizeBlocked = maintenanceTasks.every((task) => task.blockedByPolicy !== undefined);

  const handleToggleAutoOrganize = async (enabled: boolean) => {
    if (!canToggleTasks || maintenanceTasks.length === 0) return;
    setTogglingMaintenance(true);
    for (const task of maintenanceTasks) {
      if (task.blockedByPolicy !== undefined || task.enabled === enabled) continue;
      const outcome = await setTaskEnabled({
        environmentId,
        input: { id: task.id, enabled },
      });
      if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not update memory maintenance`,
            description: failureMessage(outcome),
          }),
        );
      }
    }
    setTogglingMaintenance(false);
  };

  const handleRunMaintenanceTask = async (task: ScheduledTask) => {
    if (!canRunTasks || task.blockedByPolicy !== undefined) return;
    setRunningMaintenanceTaskId(task.id);
    const outcome = await runTaskNow({
      environmentId,
      input: { id: task.id },
    });
    setRunningMaintenanceTaskId(null);
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not start memory maintenance`,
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

  const toggleExpand = (key: string) => {
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleTogglePin = async (entry: BotMemoryEntry) => {
    if (!canWrite) return;
    const nextEntry: BotMemoryEntry = {
      type: entry.type,
      slug: entry.slug,
      name: entry.name,
      description: entry.description,
      body: entry.body,
      ...(entry.pinned === true ? {} : { pinned: true }),
    };
    setSaving(true);
    const outcome = await writeMemory({
      environmentId,
      input: { botId: bot.id, entry: nextEntry },
    });
    setSaving(false);
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update memory`,
          description: failureMessage(outcome),
        }),
      );
      return;
    }
    memoriesQuery.refresh();
  };

  const saveDraft = async (draft: BotMemoryDraft, onDone: () => void) => {
    const entry = botMemoryEntryFromDraft(draft, allEntries);
    if (entry === null) return;
    setSaving(true);
    const outcome = await writeMemory({
      environmentId,
      input: { botId: bot.id, entry },
    });
    if (outcome._tag === "Failure") {
      setSaving(false);
      if (!isAtomCommandInterrupted(outcome)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save memory`,
            description: failureMessage(outcome),
          }),
        );
      }
      return;
    }
    if (draft.key !== null && (draft.key.type !== entry.type || draft.key.slug !== entry.slug)) {
      await deleteMemory({
        environmentId,
        input: { botId: bot.id, type: draft.key.type, slug: draft.key.slug },
      });
    }
    setSaving(false);
    memoriesQuery.refresh();
    onDone();
  };

  const scheduleDelete = (entry: BotMemoryEntry) => {
    const key = botMemoryEntryKey(entry);
    const existingTimer = deleteTimersRef.current.get(key);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }
    setPendingDeletes((current) => new Set([...current, key]));

    const timer = setTimeout(() => {
      deleteTimersRef.current.delete(key);
      void (async () => {
        const outcome = await deleteMemory({
          environmentId,
          input: { botId: bot.id, type: entry.type, slug: entry.slug },
        });
        setPendingDeletes((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
        if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not delete memory`,
              description: failureMessage(outcome),
            }),
          );
          return;
        }
        memoriesQuery.refresh();
      })();
    }, UNDO_DELETE_TIMEOUT_MS);

    deleteTimersRef.current.set(key, timer);

    const toastId = toastManager.add({
      type: "info",
      title: gt`Deleted "${{ name: entry.name }}"`,
      timeout: UNDO_DELETE_TIMEOUT_MS,
      actionProps: {
        children: gt`Undo`,
        onClick: () => {
          const pendingTimer = deleteTimersRef.current.get(key);
          if (pendingTimer !== undefined) {
            clearTimeout(pendingTimer);
            deleteTimersRef.current.delete(key);
          }
          setPendingDeletes((current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          });
          toastManager.close(toastId);
        },
      },
    });
  };

  const renderGroup = (title: string, entries: ReadonlyArray<BotMemoryEntry>, testId: string) => {
    if (entries.length === 0) return null;
    return (
      <div className="space-y-1.5" data-testid={testId}>
        <div className="flex items-center justify-between px-0.5">
          <span className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            {title}
          </span>
          <span className="text-2xs text-muted-foreground">{entries.length}</span>
        </div>
        <div className="space-y-1.5">
          {entries.map((entry) => {
            const key = botMemoryEntryKey(entry);
            return (
              <MemoryRow
                key={key}
                entry={entry}
                canWrite={canWrite}
                expanded={expandedKeys.has(key)}
                editing={editingKey === key}
                saving={saving}
                draft={editingKey === key ? editingDraft : null}
                onToggleExpand={() => toggleExpand(key)}
                onTogglePin={() => void handleTogglePin(entry)}
                onStartEdit={() => {
                  setCreatingDraft(null);
                  setEditingKey(key);
                  setEditingDraft(botMemoryToDraft(entry));
                }}
                onChangeDraft={setEditingDraft}
                onSaveEdit={() => {
                  if (editingDraft === null) return;
                  void saveDraft(editingDraft, () => {
                    setEditingKey(null);
                    setEditingDraft(null);
                  });
                }}
                onCancelEdit={() => {
                  setEditingKey(null);
                  setEditingDraft(null);
                }}
                onDelete={() => scheduleDelete(entry)}
              />
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3 p-3" data-testid="bot-inspector-memories">
      <div
        className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/40 px-2.5 py-2 text-2xs"
        data-testid="bot-memory-index-size"
      >
        <span className="text-muted-foreground">
          <T>MEMORY.md index</T>
        </span>
        <span className="font-mono tabular-nums text-foreground">
          {memoriesQuery.data === undefined ? (
            "…"
          ) : (
            <T>
              <Var>{formatByteSize(footprint.memoryIndexBytes)}</Var> /{" "}
              <Var>{formatByteSize(BOT_MEMORY_INDEX_MAX_BYTES)}</Var> · ≈{" "}
              <Var>{footprint.memoryIndexTokens}</Var> tokens (est.)
            </T>
          )}
        </span>
      </div>

      {maintenanceTasks.length > 0 ? (
        <div
          className="space-y-2 rounded-lg border border-border/70 bg-card/40 p-2.5"
          data-testid="bot-memory-auto-organize"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-medium text-foreground">
                <T>Auto-organize memories</T>
              </p>
              <p className="text-2xs text-muted-foreground">
                <T>Reviews new chats hourly and tidies memories weekly.</T>
              </p>
            </div>
            <Switch
              checked={autoOrganizeEnabled}
              disabled={!canToggleTasks || togglingMaintenance || autoOrganizeBlocked}
              aria-label={gt`Auto-organize memories`}
              onCheckedChange={(checked) => void handleToggleAutoOrganize(checked)}
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {reviewTask ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={
                  !canRunTasks ||
                  reviewTask.blockedByPolicy !== undefined ||
                  runningMaintenanceTaskId === reviewTask.id
                }
                onClick={() => void handleRunMaintenanceTask(reviewTask)}
              >
                <PlayIcon className="size-3" />
                <T>Review now</T>
              </Button>
            ) : null}
            {tidyTask ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={
                  !canRunTasks ||
                  tidyTask.blockedByPolicy !== undefined ||
                  runningMaintenanceTaskId === tidyTask.id
                }
                onClick={() => void handleRunMaintenanceTask(tidyTask)}
              >
                <PlayIcon className="size-3" />
                <T>Tidy now</T>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <div className="pl-0">
            <Input
              size="sm"
              aria-label={gt`Search memories`}
              placeholder={gt`Search memories…`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          {query.length > 0 ? (
            <button
              type="button"
              aria-label={gt`Clear search`}
              onClick={() => setQuery("")}
              className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          ) : null}
        </div>
        {canWrite ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={creatingDraft !== null}
            onClick={() => {
              setEditingKey(null);
              setEditingDraft(null);
              setCreatingDraft(emptyBotMemoryDraft());
            }}
          >
            <PlusIcon className="size-3.5" />
            <T>New</T>
          </Button>
        ) : null}
      </div>

      {creatingDraft !== null ? (
        <MemoryForm
          draft={creatingDraft}
          saving={saving}
          onChange={setCreatingDraft}
          onSave={() => void saveDraft(creatingDraft, () => setCreatingDraft(null))}
          onCancel={() => setCreatingDraft(null)}
        />
      ) : null}

      {memoriesQuery.error ? (
        <p className="text-xs text-destructive">{memoriesQuery.error}</p>
      ) : memoriesQuery.data === undefined ? (
        <p className="text-xs text-muted-foreground">
          <T>Loading memories…</T>
        </p>
      ) : filteredEntries.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted-foreground">
          {query.trim().length > 0 ? (
            <T>
              No memories match “<Var>{query.trim()}</Var>”.
            </T>
          ) : (
            <T>No memories yet.</T>
          )}
        </p>
      ) : (
        <div className="space-y-4">
          {renderGroup(gt`Pinned · Always in chat`, pinned, "bot-memories-pinned-group")}
          {renderGroup(gt`Searchable`, searchable, "bot-memories-searchable-group")}
        </div>
      )}
    </div>
  );
}
