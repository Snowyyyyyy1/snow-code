import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { shiftDay } from "@t3tools/client-runtime/state/todoReminders";
import { EnvironmentId, type IsoDate, ProjectId, TodoId } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { T, useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, ListTodoIcon, PlusIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState, type KeyboardEvent } from "react";

import { isElectron } from "~/env";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { m } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useProjects } from "~/state/entities";
import { todoEnvironment } from "~/state/todos";
import { useAtomCommand } from "~/state/use-atom-command";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { SidebarInset } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { stackedThreadToast } from "~/components/ui/toastHelpers";
import { Input } from "~/components/ui/input";

import { ConvertTodoDialog, type ConvertTodoTarget } from "./ConvertTodoDialog";
import {
  formatDay,
  TodoOutlineRow,
  type TodoFocusRequest,
  type TodoRowKeyInput,
} from "./TodoOutlineRow";
import {
  applyPending,
  buildOutline,
  includeUnsavedText,
  leftoverTodos,
  pendingFor,
  planDrop,
  planMoveToDay,
  planOutlineCommand,
  type OutlineChange,
  type OutlineRow,
  type PendingTodo,
  type TodoProjectFilter,
  mergeOutlineChanges,
  settlePending,
  startPending,
  todoKey,
} from "@t3tools/client-runtime/state/todoOutline";

const EVERY_PROJECT = "every-project";
const projectChoice = (environmentId: EnvironmentId, projectId: ProjectId) =>
  JSON.stringify([environmentId, projectId]);
const readProjectChoice = (value: string): TodoProjectFilter | null => {
  if (value === EVERY_PROJECT) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    return {
      environmentId: EnvironmentId.make(String(parsed[0])),
      projectId: ProjectId.make(String(parsed[1])),
    };
  } catch {
    return null;
  }
};

export function TodosPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/todos" });
  const connectedIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const projects = useProjects();
  const registry = useContext(RegistryContext);
  const todosAtom = todoEnvironment.acrossEnvironments(connectedIds);
  const todosView = useAtomValue(todosAtom);
  const upsert = useAtomCommand(todoEnvironment.upsert, "Update to-do");
  const deleteTodo = useAtomCommand(todoEnvironment.delete, "Delete to-do");
  const restoreTodos = useAtomCommand(todoEnvironment.restore, "Restore to-do");
  const [pending, setPending] = useState<ReadonlyMap<string, PendingTodo>>(new Map());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [focusRequest, setFocusRequest] = useState<TodoFocusRequest | null>(null);
  const [newText, setNewText] = useState("");
  const [converting, setConverting] = useState<ConvertTodoTarget | null>(null);
  const openNewThread = useNewThreadHandler();
  const composerRef = useRef<HTMLInputElement>(null);
  const initialComposerFocusPending = useRef(true);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const serverTodos = todosView.todos;
  const shownTodos = applyPending(serverTodos, pending);
  const now = DateTime.setZone(DateTime.nowUnsafe(), DateTime.zoneMakeLocal());
  const today = DateTime.formatIsoDate(now);
  const nowIso = DateTime.formatIso(now);
  const day = search.day ?? today;
  const projectFilter: TodoProjectFilter | null =
    search.environmentId === undefined || search.projectId === undefined
      ? null
      : { environmentId: search.environmentId, projectId: search.projectId };
  const rows = buildOutline(shownTodos, { day, project: projectFilter, collapsed });
  const leftovers =
    day === today ? leftoverTodos(shownTodos, { today, project: projectFilter }) : [];
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the composer's DOM input once the first subscription result says the list is empty
  useEffect(() => {
    if (!initialComposerFocusPending.current || todosView.waiting) return;
    initialComposerFocusPending.current = false;
    if (rows.length === 0) composerRef.current?.focus();
  }, [rows.length, todosView.waiting]);
  const projectByChoice = new Map(
    projects
      .filter((project) => connectedIds.includes(project.environmentId))
      .map((project) => [projectChoice(project.environmentId, project.id), project] as const),
  );
  const environmentLabels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const showEnvironment = environments.length > 1;
  const projectLabels = new Map(
    projects.map((project) => [`${project.environmentId}|${project.id}`, project.title] as const),
  );
  const currentProjectChoice =
    projectFilter === null
      ? EVERY_PROJECT
      : projectChoice(projectFilter.environmentId, projectFilter.projectId);

  // A reminder opens the page on its to-do; the request ends once the row has focus.
  const linkedFocus: TodoFocusRequest | null =
    search.todo === undefined ? null : { key: search.todo, caret: "end" };

  const selectSearch = (nextDay: IsoDate, project: TodoProjectFilter | null) => {
    void navigate({
      to: "/todos",
      search: {
        ...(nextDay === today ? {} : { day: nextDay }),
        ...(project === null
          ? {}
          : { environmentId: project.environmentId, projectId: project.projectId }),
      },
      replace: true,
    });
  };

  const commitChanges = (
    changesInput: ReadonlyArray<OutlineChange>,
    options: {
      readonly focus?: TodoFocusRequest | null;
      readonly collapsed?: { readonly key: string; readonly value: boolean };
      readonly undoable?: boolean;
    } = {},
  ) => {
    const changes = mergeOutlineChanges(changesInput);
    if (options.focus !== undefined) setFocusRequest(options.focus);
    if (options.collapsed !== undefined) {
      const { key, value } = options.collapsed;
      setCollapsed((current) => {
        const next = new Set(current);
        if (value) next.add(key);
        else next.delete(key);
        return next;
      });
    }
    if (changes.length === 0) return;

    const entriesByChange = changes.map(
      (change) => [change, pendingFor(change, shownTodos, nowIso)] as const,
    );
    setPending((current) =>
      startPending(
        current,
        entriesByChange.flatMap(([, entries]) => entries),
      ),
    );

    for (const [change, entries] of entriesByChange) {
      const keys = entries.map(([key]) => key);
      const run =
        change.deleteId !== undefined
          ? deleteTodo({ environmentId: change.environmentId, input: { id: change.deleteId } })
          : upsert({ environmentId: change.environmentId, input: change.upsert! });
      void run.then((result) => {
        setPending((current) =>
          settlePending(current, keys, result._tag === "Success", registry.get(todosAtom).todos),
        );
        if (result._tag !== "Success" || change.deleteId === undefined || options.undoable !== true)
          return;
        if (!("deletedIds" in result.value)) return;
        const deletedIds = result.value.deletedIds;
        if (deletedIds.length === 0) return;
        const environmentId = change.environmentId;
        let toastId: Parameters<typeof toastManager.close>[0];
        toastId = toastManager.add(
          stackedThreadToast({
            type: "info",
            title: gt`To-do deleted`,
            timeout: 8000,
            actionProps: {
              children: gt`Undo`,
              onClick: () => {
                toastManager.close(toastId);
                const restoredKeys = deletedIds.map((id) => todoKey(environmentId, id));
                void restoreTodos({ environmentId, input: { ids: deletedIds } }).then(() =>
                  setPending((current) => {
                    const next = new Map(current);
                    for (const key of restoredKeys) next.delete(key);
                    return next;
                  }),
                );
              },
            },
          }),
        );
      });
    }
  };

  const defaultEnvironmentId = () => {
    if (projectFilter !== null) return projectFilter.environmentId;
    if (primaryEnvironmentId !== null && connectedIds.includes(primaryEnvironmentId))
      return primaryEnvironmentId;
    return connectedIds[0] ?? null;
  };
  const canCreate = useAtomValue(todoEnvironment.upsert.permissionAtom(defaultEnvironmentId()));

  const createTodo = (text: string) => {
    const environmentId = defaultEnvironmentId();
    if (environmentId === null || !canCreate) return;
    const id = TodoId.make(randomUUID());
    commitChanges(
      [
        {
          environmentId,
          upsert: {
            id,
            text,
            parentId: null,
            projectId: projectFilter?.projectId ?? null,
            day,
          },
        },
      ],
      { focus: { key: todoKey(environmentId, id), caret: "end" } },
    );
    setNewText("");
  };

  const handleCommand = (
    command: Parameters<typeof planOutlineCommand>[0],
    key: string,
    input: TodoRowKeyInput,
  ) => {
    const row = rows.find((candidate) => candidate.key === key);
    if (row === undefined) return;
    const planned = planOutlineCommand(command, key, {
      rows,
      todos: shownTodos,
      newId: () => TodoId.make(randomUUID()),
      text: input.text,
      caret: input.caret,
      day,
    });
    const withText =
      command === "delete" || command === "removeEmpty"
        ? planned
        : includeUnsavedText(planned, row, input.text);
    commitChanges(withText.changes, {
      focus: withText.focus,
      ...(withText.collapsed === undefined ? {} : { collapsed: withText.collapsed }),
      undoable: command === "delete",
    });
  };

  const handleDragEnd = (event: DragEndEvent) => {
    if (event.over === null) return;
    const change = planDrop(rows, shownTodos, String(event.active.id), String(event.over.id));
    if (change !== null) commitChanges([change]);
  };

  const toggleCollapsed = (key: string, value: boolean) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (value) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const convertTodo = async (projectId: ProjectId, prompt: string) => {
    if (converting === null) return;
    const { environmentId, todo } = converting;
    const opened = await openNewThread(scopeProjectRef(environmentId, projectId), { prompt });
    if (opened === null) return;
    setConverting(null);
    // The draft keeps this thread id when sent, so the to-do follows the thread from its first turn.
    void upsert({
      environmentId,
      input: { id: todo.id, threadId: opened.threadId, projectId },
    });
  };

  const onComposerKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    createTodo(event.currentTarget.value.trim());
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("todos", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Today breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">{day === today ? <T>Today</T> : formatDay(day, today)}</h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="ms-auto flex shrink-0 items-center gap-2">
            <div role="group" aria-label={gt`Day`} className="flex items-center gap-1">
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt`Previous day`}
                onClick={() => selectSearch(shiftDay(day, -1), projectFilter)}
              >
                <ChevronLeftIcon />
              </Button>
              <Input
                type="date"
                size="sm"
                aria-label={gt`Pick a day`}
                className="w-36"
                value={day}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (value.slice(0, 4) >= "1970") selectSearch(value, projectFilter);
                }}
              />
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt`Next day`}
                onClick={() => selectSearch(shiftDay(day, 1), projectFilter)}
              >
                <ChevronRightIcon />
              </Button>
              {day === today ? null : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => selectSearch(today, projectFilter)}
                >
                  <T>Back to today</T>
                </Button>
              )}
            </div>
            <Select
              value={currentProjectChoice}
              onValueChange={(value) => {
                if (typeof value === "string") selectSearch(day, readProjectChoice(value));
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Filter by project`} className="w-44">
                <SelectValue>
                  {projectFilter === null
                    ? m("All projects")
                    : (projectLabels.get(
                        `${projectFilter.environmentId}|${projectFilter.projectId}`,
                      ) ?? m("All projects"))}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={EVERY_PROJECT}>
                  <T>All projects</T>
                </SelectItem>
                {[...projectByChoice.entries()].map(([value, project]) => (
                  <SelectItem key={value} value={value}>
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="min-w-0 flex-1 truncate">{project.title}</span>
                      {showEnvironment ? (
                        <span className="shrink-0 text-muted-foreground">
                          {environmentLabels.get(project.environmentId)}
                        </span>
                      ) : null}
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Button size="sm" disabled={!canCreate} onClick={() => createTodo("")}>
              <PlusIcon />
              <T>New line</T>
            </Button>
          </div>
        </WorkspacePageHeader>
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
          <div className="mx-auto flex min-h-full w-full max-w-4xl flex-col px-3 py-3">
            {todosView.failedEnvironmentIds.length > 0 ? (
              <div className="mb-2 rounded-md border border-destructive/30 bg-destructive/8 px-3 py-2 text-sm text-destructive">
                <T>Some servers could not send their to-dos.</T>
              </div>
            ) : null}
            {leftovers.length === 0 ? null : (
              <section
                aria-label={gt`Left over from earlier days`}
                className="mb-3 rounded-lg border border-border/70 bg-muted/30 px-2 py-1.5"
              >
                <h2 className="px-1 pb-1 text-xs font-medium text-muted-foreground">
                  <T>Left over from earlier days</T>
                </h2>
                <ul className="m-0 list-none p-0">
                  {leftovers.map((leftover) => (
                    <li key={leftover.key} className="flex items-center gap-2 rounded px-1 py-0.5">
                      <span className="min-w-0 flex-1 truncate text-sm">
                        {leftover.todo.text === "" ? gt`Untitled` : leftover.todo.text}
                      </span>
                      <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                        {formatDay(leftover.day, today)}
                      </span>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canCreate}
                        onClick={() =>
                          commitChanges([
                            planMoveToDay(leftover.environmentId, leftover.todo, today),
                          ])
                        }
                      >
                        <T>Move to today</T>
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {rows.length === 0 ? (
              <Empty className="my-auto">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <ListTodoIcon />
                  </EmptyMedia>
                  <EmptyTitle>
                    <T>Nothing written for this day</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      Write below. Enter makes the next line, Tab indents it, and Command-Enter on
                      Mac or Ctrl-Enter elsewhere turns a line into a to-do, then checks it off.
                    </T>
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent />
              </Empty>
            ) : (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                modifiers={[restrictToVerticalAxis, restrictToParentElement]}
                onDragEnd={handleDragEnd}
              >
                <SortableContext
                  items={rows.map((row) => row.key)}
                  strategy={verticalListSortingStrategy}
                >
                  <ol aria-label={gt`Day outline`} className="m-0 list-none p-0">
                    {rows.map((row) => (
                      <TodoOutlineRow
                        key={row.key}
                        row={row}
                        today={today}
                        now={nowIso}
                        projectLabel={
                          row.todo.projectId === null
                            ? null
                            : (projectLabels.get(`${row.environmentId}|${row.todo.projectId}`) ??
                              null)
                        }
                        environmentLabel={
                          showEnvironment
                            ? (environmentLabels.get(row.environmentId) ?? row.environmentId)
                            : null
                        }
                        focus={focusRequest ?? linkedFocus}
                        autoFocus={false}
                        onCommand={handleCommand}
                        onTextCommit={(target: OutlineRow, text) =>
                          commitChanges([
                            {
                              environmentId: target.environmentId,
                              upsert: { id: target.todo.id, text },
                            },
                          ])
                        }
                        onToggleComplete={(target) =>
                          commitChanges([
                            {
                              environmentId: target.environmentId,
                              upsert: {
                                id: target.todo.id,
                                completed: target.todo.completedAt === null,
                              },
                            },
                          ])
                        }
                        onToggleCollapsed={toggleCollapsed}
                        onFocusHandled={(key) => {
                          if (focusRequest?.key === key) setFocusRequest(null);
                          if (search.todo === key) {
                            void navigate({
                              to: "/todos",
                              search: { ...search, todo: undefined },
                              replace: true,
                            });
                          }
                        }}
                        onSchedule={(target, patch) =>
                          commitChanges([
                            patch.day === undefined
                              ? {
                                  environmentId: target.environmentId,
                                  upsert: { id: target.todo.id, remindAt: patch.remindAt ?? null },
                                }
                              : planMoveToDay(target.environmentId, target.todo, patch.day),
                          ])
                        }
                        onConvert={(target) =>
                          setConverting({ environmentId: target.environmentId, todo: target.todo })
                        }
                      />
                    ))}
                  </ol>
                </SortableContext>
              </DndContext>
            )}
            <div className="mt-auto pt-3">
              <input
                aria-label={gt`Add a line`}
                className="h-10 w-full rounded-lg border border-input bg-background px-3 text-sm outline-none placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
                placeholder={gt`Write a to-do and press Enter`}
                value={newText}
                disabled={!canCreate}
                ref={composerRef}
                onChange={(event) => setNewText(event.currentTarget.value)}
                onKeyDown={onComposerKeyDown}
              />
            </div>
          </div>
        </div>
      </div>
      <ConvertTodoDialog
        target={converting}
        todos={shownTodos
          .filter((scoped) => scoped.environmentId === converting?.environmentId)
          .map((scoped) => scoped.todo)}
        projects={projects.filter((project) => project.environmentId === converting?.environmentId)}
        onClose={() => setConverting(null)}
        onConvert={convertTodo}
      />
    </SidebarInset>
  );
}
