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
import {
  addTodoMention,
  removeInlineTodoMention,
  removeTodoMention,
  stripTodoInlineMentions,
  syncTodoMentionThreadIds,
} from "@t3tools/client-runtime/state/todoMention";
import {
  EnvironmentId,
  type DesktopTodayCompanionState,
  type IsoDate,
  ProjectId,
  TodoId,
} from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import {
  CalendarIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EllipsisIcon,
  ListTodoIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
} from "lucide-react";
import {
  useContext,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { isElectron } from "~/env";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { m } from "~/i18n/messages";
import { cn, isMacPlatform, randomUUID } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useProjects } from "~/state/entities";
import { todoEnvironment } from "~/state/todos";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { useNavigateToMainApp } from "~/components/sidebar/mainAppLocation";
import { Button } from "~/components/ui/button";
import { Calendar } from "~/components/ui/calendar";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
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

import { ConvertTodoDialog, type ConvertTodoTarget } from "./ConvertTodoDialog";
import { TODAY_COLUMN_PINNED_STORAGE_KEY } from "./todayColumn";
import {
  formatDay,
  TodoOutlineRow,
  type TodoCaretTarget,
  type TodoFocusRequest,
  type TodoRowKeyInput,
} from "./TodoOutlineRow";
import { caretOffsetFromPoint, setSelectionOffsets } from "./todoOutlineCaret";
import {
  applyPending,
  buildOutline,
  includeUnsavedText,
  leftoverTodos,
  pendingFor,
  planAddChild,
  planDrop,
  planMoveToDay,
  planOutlineCommand,
  type OutlineChange,
  type OutlineCommand,
  type OutlineRow,
  type OutlineViewAction,
  type OutlineZoom,
  type PendingTodo,
  type TodoProjectFilter,
  mergeOutlineChanges,
  settlePending,
  startPending,
  todoKey,
} from "@t3tools/client-runtime/state/todoOutline";
import {
  EMPTY_OUTLINE_HISTORY,
  invertChanges,
  outlineAncestors,
  outlineMarkdown,
  planBatch,
  planBatchMoveToDay,
  planPaste,
  recordOutlineStep,
  takeOutlineStep,
  topSelectedRows,
  type OutlineBatchCommand,
  type OutlineHistory,
  type OutlineHistoryMode,
  type PastedLine,
} from "@t3tools/client-runtime/state/todoOutlineEdit";

const EVERY_PROJECT = "every-project";
const FULL_WIDTH_KEY = "t3code:todos-full-width";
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

/** A `todoKey` back into the line it names. */
const readZoom = (key: string | undefined): OutlineZoom | null => {
  if (key === undefined) return null;
  const split = key.indexOf("|");
  if (split <= 0 || split === key.length - 1) return null;
  return {
    environmentId: EnvironmentId.make(key.slice(0, split)),
    id: TodoId.make(key.slice(split + 1)),
  };
};

const localDate = (day: IsoDate) => new Date(`${day}T12:00:00`);
const isoDay = (date: Date): IsoDate =>
  `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

interface BlockSelection {
  readonly anchor: string;
  readonly head: string;
}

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
  const [activeRowKey, setActiveRowKey] = useState<string | null>(null);
  const [highlightedRowKey, setHighlightedRowKey] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<TodoFocusRequest | null>(null);
  const [history, setHistory] = useState<OutlineHistory>(EMPTY_OUTLINE_HISTORY);
  const [selection, setSelection] = useState<BlockSelection | null>(null);
  const goalXRef = useRef<number | null>(null);
  const activeCommitRef = useRef<{ key: string; commit: () => void } | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [fullWidth, setFullWidth] = useLocalStorage(FULL_WIDTH_KEY, false, Schema.Boolean);
  const [todayPinned, setTodayPinned] = useLocalStorage(
    TODAY_COLUMN_PINNED_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const openMainApp = useNavigateToMainApp();
  // Companion mode is this page in its own window, opened with `?companion=true`.
  const companion = search.companion === true;
  const [companionState, setCompanionState] = useState<DesktopTodayCompanionState | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the always-on-top flag lives in the main process, so the companion reads it once on mount
  useEffect(() => {
    if (!companion || window.desktopBridge === undefined) return;
    void window.desktopBridge.getTodayCompanionState().then(setCompanionState);
  }, [companion]);
  const [converting, setConverting] = useState<ConvertTodoTarget | null>(null);
  const [, setMidnightTick] = useState(0);
  const openNewThread = useNewThreadHandler();
  const outlineRef = useRef<HTMLOListElement>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const serverTodos = todosView.todos;
  const shownTodos = applyPending(serverTodos, pending);
  const now = DateTime.setZone(DateTime.nowUnsafe(), DateTime.zoneMakeLocal());
  const today = DateTime.formatIsoDate(now);
  const nowIso = DateTime.formatIso(now);
  const zoom = readZoom(search.focus);
  const zoomChain = zoom === null ? [] : outlineAncestors(shownTodos, zoom);
  const zoomGone = zoom !== null && zoomChain.length === 0 && !todosView.waiting;
  const day = zoomChain[0]?.day ?? search.day ?? today;
  const projectFilter: TodoProjectFilter | null =
    search.environmentId === undefined || search.projectId === undefined
      ? null
      : { environmentId: search.environmentId, projectId: search.projectId };
  const linkedTarget =
    search.todo === undefined
      ? null
      : (shownTodos.find(
          (scoped) => todoKey(scoped.environmentId, scoped.todo.id) === search.todo,
        ) ?? null);
  const linkedAncestors =
    linkedTarget === null
      ? []
      : outlineAncestors(shownTodos, {
          environmentId: linkedTarget.environmentId,
          id: linkedTarget.todo.id,
        });
  const linkedRootDay = linkedAncestors[0]?.day ?? linkedTarget?.todo.day ?? null;
  const linkedCollapsedAncestors =
    linkedTarget === null
      ? []
      : linkedAncestors
          .slice(0, -1)
          .map((ancestor) => todoKey(linkedTarget.environmentId, ancestor.id))
          .filter((key) => collapsed.has(key));
  const effectiveCollapsed: ReadonlySet<string> =
    linkedCollapsedAncestors.length === 0
      ? collapsed
      : new Set([...collapsed].filter((key) => !linkedCollapsedAncestors.includes(key)));
  const outlineOptions = {
    day,
    project: zoom === null ? projectFilter : null,
    collapsed: effectiveCollapsed,
    zoom: zoomGone ? null : zoom,
  };
  const rows = zoomGone ? [] : buildOutline(shownTodos, outlineOptions);
  const leftovers =
    day === today && zoom === null
      ? leftoverTodos(shownTodos, { today, project: projectFilter })
      : [];
  const daysWithLines = [
    ...new Set(shownTodos.filter((scoped) => scoped.todo.parentId === null).map((s) => s.todo.day)),
  ].map(localDate);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-renders at local midnight so an open page moves to the new day
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const scheduleMidnight = () => {
      const midnight = new Date();
      midnight.setHours(24, 0, 1, 0);
      timer = setTimeout(() => {
        setMidnightTick((tick) => tick + 1);
        scheduleMidnight();
      }, +midnight - Date.now());
    };
    scheduleMidnight();
    return () => clearTimeout(timer);
  }, []);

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases window drag-selection listeners if the page unmounts mid-drag.
  useEffect(() => () => dragCleanupRef.current?.(), []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the brief deep-link row highlight after it fades.
  useEffect(() => {
    if (highlightedRowKey === null) return;
    const timer = setTimeout(() => {
      setHighlightedRowKey((current) => (current === highlightedRowKey ? null : current));
    }, 1800);
    return () => clearTimeout(timer);
  }, [highlightedRowKey]);

  const linkedZoomMismatch =
    linkedTarget !== null &&
    zoom !== null &&
    !linkedAncestors.some(
      (ancestor) => linkedTarget.environmentId === zoom.environmentId && ancestor.id === zoom.id,
    );
  const linkedProjectMismatch =
    linkedTarget !== null &&
    projectFilter !== null &&
    (linkedTarget.environmentId !== projectFilter.environmentId ||
      linkedTarget.todo.projectId !== projectFilter.projectId);
  const linkedDayMismatch = linkedRootDay !== null && zoom === null && day !== linkedRootDay;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aligns the router day, zoom, and project filter when opening a deep link (`?todo=...`).
  useEffect(() => {
    if (search.todo === undefined || linkedTarget === null || linkedRootDay === null) return;
    if (linkedDayMismatch || linkedZoomMismatch || linkedProjectMismatch) {
      void navigate({
        to: "/todos",
        search: {
          ...(companion ? { companion: true } : {}),
          ...(linkedRootDay === today ? {} : { day: linkedRootDay }),
          todo: search.todo,
        },
        replace: true,
      });
    }
  }, [
    companion,
    linkedDayMismatch,
    linkedProjectMismatch,
    linkedRootDay,
    linkedTarget,
    linkedZoomMismatch,
    navigate,
    search.todo,
    today,
  ]);

  // A reminder or item deep link opens the page on its to-do once it is visible in the current outline.
  const linkedVisible = search.todo !== undefined && rows.some((row) => row.key === search.todo);
  const linkedFocus: TodoFocusRequest | null =
    linkedVisible && search.todo !== undefined ? { key: search.todo, caret: "end" } : null;
  const effectiveFocus = focusRequest ?? linkedFocus;
  const effectiveActiveRowKey = activeRowKey ?? effectiveFocus?.key ?? null;

  const clearGoalX = () => {
    goalXRef.current = null;
  };

  const registerCommit = (key: string, commit: (() => void) | null) => {
    if (commit === null) {
      if (activeCommitRef.current?.key === key) activeCommitRef.current = null;
      return;
    }
    activeCommitRef.current = { key, commit };
  };

  const flushActiveDraft = () => {
    activeCommitRef.current?.commit();
  };

  const activateRow = (key: string, caret: TodoCaretTarget) => {
    if (activeCommitRef.current !== null && activeCommitRef.current.key !== key) {
      activeCommitRef.current.commit();
    }
    setSelection(null);
    setActiveRowKey(key);
    setFocusRequest({ key, caret });
  };

  const deactivateRow = (key: string) => {
    setActiveRowKey((current) => (current === key ? null : current));
  };

  const startPointerDragSelect = (
    anchorKey: string,
    options: {
      readonly fromInactive: boolean;
      readonly startOffset: number;
      readonly startX: number;
      readonly startY: number;
    },
  ) => {
    dragCleanupRef.current?.();
    let crossed = false;
    let draggedInRow = false;

    const findRowElements = () => {
      const outline = outlineRef.current;
      if (outline === null) return [];
      return [...outline.querySelectorAll<HTMLElement>("[data-todo-row-key]")];
    };

    const rowKeyAtPoint = (
      clientX: number,
      clientY: number,
      rowEls: ReadonlyArray<HTMLElement>,
    ) => {
      const hit = document
        .elementFromPoint(clientX, clientY)
        ?.closest<HTMLElement>("[data-todo-row-key]");
      if (hit?.dataset.todoRowKey !== undefined) return hit.dataset.todoRowKey;
      for (const el of rowEls) {
        const rect = el.getBoundingClientRect();
        if (clientY >= rect.top && clientY <= rect.bottom) {
          return el.dataset.todoRowKey ?? null;
        }
      }
      const first = rowEls[0];
      const last = rowEls.at(-1);
      if (first !== undefined && clientY < first.getBoundingClientRect().top) {
        return first.dataset.todoRowKey ?? null;
      }
      if (last !== undefined && clientY > last.getBoundingClientRect().bottom) {
        return last.dataset.todoRowKey ?? null;
      }
      return null;
    };

    const onMove = (moveEvent: MouseEvent) => {
      if ((moveEvent.buttons & 1) === 0) {
        cleanup();
        return;
      }
      const rowEls = findRowElements();
      const anchorEl = rowEls.find((el) => el.dataset.todoRowKey === anchorKey);
      const anchorRect = anchorEl?.getBoundingClientRect() ?? null;
      const outsideAnchorY =
        anchorRect !== null &&
        (moveEvent.clientY < anchorRect.top || moveEvent.clientY > anchorRect.bottom);
      const overKey = rowKeyAtPoint(moveEvent.clientX, moveEvent.clientY, rowEls);

      if (!crossed && overKey !== null && overKey !== anchorKey && outsideAnchorY) {
        crossed = true;
        flushActiveDraft();
        clearGoalX();
        setActiveRowKey(null);
        setFocusRequest(null);
        window.getSelection()?.removeAllRanges();
        setSelection({ anchor: anchorKey, head: overKey });
        outlineRef.current?.focus();
        return;
      }

      if (crossed) {
        if (overKey !== null) setSelection({ anchor: anchorKey, head: overKey });
        return;
      }

      if (options.fromInactive) {
        if (
          !draggedInRow &&
          Math.abs(moveEvent.clientX - options.startX) <= 3 &&
          Math.abs(moveEvent.clientY - options.startY) <= 3
        ) {
          return;
        }
        draggedInRow = true;
        const editable = [
          ...(outlineRef.current?.querySelectorAll<HTMLElement>("[data-todo-input-key]") ?? []),
        ].find((el) => el.dataset.todoInputKey === anchorKey);
        if (editable !== undefined) {
          const endOffset = caretOffsetFromPoint(editable, moveEvent.clientX, moveEvent.clientY);
          setSelectionOffsets(editable, options.startOffset, endOffset);
        }
      }
    };

    const cleanup = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
      window.removeEventListener("blur", cleanup);
      if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
    window.addEventListener("blur", cleanup);
    dragCleanupRef.current = cleanup;
  };

  const selectedKeys: ReadonlySet<string> = (() => {
    if (selection === null) return new Set();
    const anchor = rows.findIndex((row) => row.key === selection.anchor);
    const head = rows.findIndex((row) => row.key === selection.head);
    if (anchor === -1 || head === -1) return new Set();
    const [from, to] = anchor < head ? [anchor, head] : [head, anchor];
    return new Set(rows.slice(from, to + 1).map((row) => row.key));
  })();

  const selectSearch = (nextDay: IsoDate, project: TodoProjectFilter | null) => {
    flushActiveDraft();
    clearGoalX();
    setActiveRowKey(null);
    setFocusRequest(null);
    setSelection(null);
    void navigate({
      to: "/todos",
      search: {
        ...(companion ? { companion: true } : {}),
        ...(nextDay === today ? {} : { day: nextDay }),
        ...(project === null
          ? {}
          : { environmentId: project.environmentId, projectId: project.projectId }),
      },
      replace: true,
    });
  };

  const zoomTo = (key: string | null) => {
    flushActiveDraft();
    clearGoalX();
    setActiveRowKey(null);
    setFocusRequest(null);
    setSelection(null);
    void navigate({
      to: "/todos",
      search: {
        ...(companion ? { companion: true } : {}),
        ...(search.day === undefined ? {} : { day: search.day }),
        ...(projectFilter === null
          ? {}
          : { environmentId: projectFilter.environmentId, projectId: projectFilter.projectId }),
        ...(key === null ? {} : { focus: key }),
      },
    });
  };

  const commitChanges = (
    changesInput: ReadonlyArray<OutlineChange>,
    options: {
      readonly focus?: TodoFocusRequest | null;
      readonly collapsed?: { readonly key: string; readonly value: boolean };
      readonly undoable?: boolean;
      readonly history?: OutlineHistoryMode;
    } = {},
  ) => {
    const changes = mergeOutlineChanges(changesInput);
    if (options.focus !== undefined) {
      setFocusRequest(options.focus);
      setActiveRowKey(options.focus?.key ?? null);
    }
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

    const inverse = invertChanges(changes, shownTodos);
    setHistory((current) => recordOutlineStep(current, options.history ?? "edit", inverse));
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
      const { environmentId } = change;
      const run =
        change.restore !== undefined
          ? restoreTodos({ environmentId, input: { ids: change.restore.map((todo) => todo.id) } })
          : change.deleteId !== undefined
            ? deleteTodo({ environmentId, input: { id: change.deleteId } })
            : upsert({ environmentId, input: change.upsert! });
      void run.then((result) => {
        setPending((current) =>
          settlePending(current, keys, result._tag === "Success", registry.get(todosAtom).todos),
        );
        if (result._tag !== "Success" || change.deleteId === undefined || options.undoable !== true)
          return;
        if (!("deletedIds" in result.value)) return;
        const deletedIds = result.value.deletedIds;
        if (deletedIds.length === 0) return;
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

  // The layout hides the pinned column on this page, so unpinning here also returns to the main app.
  const togglePinned = () => {
    setTodayPinned(!todayPinned);
    void openMainApp();
  };

  const openCompanion = () => {
    if (window.desktopBridge === undefined) {
      window.open("/todos", "_blank", "noopener");
      return;
    }
    void window.desktopBridge.openTodayCompanion();
  };

  const setCompanionAlwaysOnTop = (enabled: boolean) => {
    if (window.desktopBridge === undefined) return;
    void window.desktopBridge.setTodayCompanionAlwaysOnTop(enabled).then(setCompanionState);
  };

  const runHistory = (mode: "undo" | "redo") => {
    flushActiveDraft();
    clearGoalX();
    const taken = takeOutlineStep(history, mode);
    if (taken === null) return;
    setHistory(taken.history);
    const activeDeleted =
      activeRowKey !== null &&
      taken.step.some(
        (change) =>
          change.deleteId !== undefined &&
          todoKey(change.environmentId, change.deleteId) === activeRowKey,
      );
    const fallbackTarget = taken.step.find(
      (change) =>
        change.upsert !== undefined || (change.restore !== undefined && change.restore.length > 0),
    );
    const fallbackKey =
      fallbackTarget?.upsert !== undefined
        ? todoKey(fallbackTarget.environmentId, fallbackTarget.upsert.id)
        : fallbackTarget?.restore?.[0] !== undefined
          ? todoKey(fallbackTarget.environmentId, fallbackTarget.restore[0].id)
          : null;
    commitChanges(taken.step, {
      history: mode,
      ...(activeDeleted && fallbackKey !== null
        ? { focus: { key: fallbackKey, caret: "end" } }
        : {}),
    });
  };

  const defaultEnvironmentId = () => {
    if (zoom !== null) return zoom.environmentId;
    if (projectFilter !== null) return projectFilter.environmentId;
    if (primaryEnvironmentId !== null && connectedIds.includes(primaryEnvironmentId))
      return primaryEnvironmentId;
    return connectedIds[0] ?? null;
  };
  const canCreate = useAtomValue(todoEnvironment.upsert.permissionAtom(defaultEnvironmentId()));

  const appendLine = () => {
    const environmentId = defaultEnvironmentId();
    if (environmentId === null || !canCreate || zoomGone) return;
    flushActiveDraft();
    clearGoalX();
    setSelection(null);
    const id = TodoId.make(randomUUID());
    commitChanges(
      [
        {
          environmentId,
          upsert: {
            id,
            text: "",
            parentId: zoom?.id ?? null,
            projectId: projectFilter?.projectId ?? null,
            day,
          },
        },
      ],
      { focus: { key: todoKey(environmentId, id), caret: "end" } },
    );
  };

  const handleBlankCanvasMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !canCreate || zoomGone) return;
    event.preventDefault();
    clearGoalX();
    const last = rows.at(-1);
    if (last !== undefined && last.todo.text === "" && last.todo.mentionThreadIds.length === 0) {
      activateRow(last.key, "end");
      return;
    }
    appendLine();
  };

  const selectBlock = (key: string) => {
    clearGoalX();
    setActiveRowKey(null);
    setFocusRequest(null);
    setSelection({ anchor: key, head: key });
    outlineRef.current?.focus();
  };

  const handleCommand = (
    command: OutlineCommand | OutlineViewAction,
    key: string,
    input: TodoRowKeyInput,
  ) => {
    const row = rows.find((candidate) => candidate.key === key);
    if (row === undefined) return;
    if (command === "zoomIn" || command === "zoomOut" || command === "selectBlock") {
      clearGoalX();
      if (input.text !== row.todo.text) {
        commitChanges([
          { environmentId: row.environmentId, upsert: { id: row.todo.id, text: input.text } },
        ]);
      }
      if (command === "selectBlock") selectBlock(key);
      else if (command === "zoomIn") zoomTo(key);
      else if (zoom !== null) {
        const parent = zoomChain.at(-2);
        zoomTo(parent === undefined ? null : todoKey(zoom.environmentId, parent.id));
      }
      return;
    }
    const planned = planOutlineCommand(command, key, {
      rows,
      todos: shownTodos,
      newId: () => TodoId.make(randomUUID()),
      text: input.text,
      caret: input.caret,
      day,
    });
    const withText =
      command === "delete" ||
      command === "removeEmpty" ||
      command === "mergeUp" ||
      command === "mergeDown" ||
      (command === "split" && (input.caret > 0 || input.text === ""))
        ? planned
        : includeUnsavedText(planned, row, input.text);
    let nextFocus: TodoFocusRequest | null = withText.focus;
    if (command === "focusPrevious" || command === "focusNext") {
      if (goalXRef.current === null && input.goalX !== undefined) {
        goalXRef.current = input.goalX;
      }
      const x = goalXRef.current ?? input.goalX;
      if (nextFocus !== null && x !== undefined) {
        nextFocus = {
          key: nextFocus.key,
          caret: {
            goalX: x,
            edge: command === "focusPrevious" ? "bottom" : "top",
          },
        };
      }
    } else {
      clearGoalX();
    }
    commitChanges(withText.changes, {
      ...(nextFocus !== null
        ? { focus: nextFocus }
        : command === "delete" || command === "removeEmpty"
          ? { focus: null }
          : {}),
      ...(withText.collapsed === undefined ? {} : { collapsed: withText.collapsed }),
      undoable: command === "delete",
    });
  };

  const handlePaste = (
    row: OutlineRow,
    input: TodoRowKeyInput,
    lines: ReadonlyArray<PastedLine>,
  ) => {
    const plan = planPaste(
      row.key,
      {
        rows,
        todos: shownTodos,
        newId: () => TodoId.make(randomUUID()),
        text: input.text,
        caret: input.caret,
        day,
      },
      lines,
    );
    if (plan !== null) commitChanges(plan.changes, { focus: plan.focus });
  };

  const runBatch = (command: OutlineBatchCommand) => {
    commitChanges(
      planBatch(command, selectedKeys, {
        rows,
        todos: shownTodos,
        newId: () => TodoId.make(randomUUID()),
        day,
        now: nowIso,
        rebuild: (todos) => buildOutline(todos, outlineOptions),
      }),
    );
    if (command === "delete") setSelection(null);
  };

  const copyMarkdown = (roots: ReadonlyArray<OutlineRow>) => {
    const markdown = outlineMarkdown(shownTodos, roots);
    void writeTextToClipboard(markdown).then(
      () =>
        toastManager.add(stackedThreadToast({ type: "success", title: gt`Copied as Markdown` })),
      () =>
        toastManager.add(
          stackedThreadToast({ type: "error", title: gt`Could not copy the lines` }),
        ),
    );
  };

  const handleAddChild = (row: OutlineRow, text: string) => {
    clearGoalX();
    const planned = planAddChild(row.key, {
      rows,
      todos: shownTodos,
      newId: () => TodoId.make(randomUUID()),
      text,
      day,
    });
    commitChanges(planned.changes, {
      ...(planned.focus === null ? {} : { focus: planned.focus }),
      ...(planned.collapsed === undefined ? {} : { collapsed: planned.collapsed }),
    });
  };

  const copyItemLink = (row: OutlineRow) => {
    const url = new URL("/todos", window.location.origin);
    url.searchParams.set("day", row.todo.day);
    url.searchParams.set("todo", row.key);
    void writeTextToClipboard(url.toString()).then(
      () => toastManager.add(stackedThreadToast({ type: "success", title: gt`Link copied` })),
      () =>
        toastManager.add(stackedThreadToast({ type: "error", title: gt`Could not copy the link` })),
    );
  };

  const copyDayLink = () => {
    const url = new URL("/todos", window.location.origin);
    url.searchParams.set("day", day);
    void writeTextToClipboard(url.toString()).then(
      () => toastManager.add(stackedThreadToast({ type: "success", title: gt`Link copied` })),
      () =>
        toastManager.add(stackedThreadToast({ type: "error", title: gt`Could not copy the link` })),
    );
  };

  const onSelectionKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    if (selection === null || event.target !== event.currentTarget) return;
    const mac = isMacPlatform(navigator.platform);
    const mod = mac ? event.metaKey : event.ctrlKey;
    const letter = event.key.toLowerCase();
    const headIndex = rows.findIndex((row) => row.key === selection.head);
    const handled = (() => {
      switch (event.key) {
        case "Escape":
          setSelection(null);
          return true;
        case "Enter":
          if (mod) runBatch("cycleTodo");
          else {
            activateRow(selection.head, "end");
          }
          return true;
        case "Backspace":
        case "Delete":
          runBatch("delete");
          return true;
        case "Tab":
          runBatch(event.shiftKey ? "outdent" : "indent");
          return true;
        case "ArrowUp":
        case "ArrowDown": {
          if (mod && event.shiftKey) {
            runBatch(event.key === "ArrowUp" ? "moveUp" : "moveDown");
            return true;
          }
          const next = rows[headIndex + (event.key === "ArrowUp" ? -1 : 1)];
          if (next !== undefined) {
            setSelection(
              event.shiftKey
                ? { ...selection, head: next.key }
                : { anchor: next.key, head: next.key },
            );
          }
          return true;
        }
      }
      if (!mod) return false;
      if (letter === "a") {
        const first = rows[0];
        const last = rows.at(-1);
        if (first !== undefined && last !== undefined) {
          setSelection({ anchor: first.key, head: last.key });
        }
        return true;
      }
      if (letter === "c" || letter === "x") {
        copyMarkdown(topSelectedRows(rows, selectedKeys));
        if (letter === "x") runBatch("delete");
        return true;
      }
      if (letter === "z" || (letter === "y" && !mac)) {
        runHistory(letter === "y" || event.shiftKey ? "redo" : "undo");
        return true;
      }
      return false;
    })();
    if (handled) event.preventDefault();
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

  const dayTitle = day === today ? gt`Today` : formatDay(day, today);
  const selectedCount = selectedKeys.size;

  return (
    <SidebarInset
      {...workspaceAreaProps("todos", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Today breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current={zoom === null}>
              {zoom === null ? (
                <h1 className="truncate">{dayTitle}</h1>
              ) : (
                <button
                  type="button"
                  className="truncate hover:text-foreground"
                  onClick={() => zoomTo(null)}
                >
                  {dayTitle}
                </button>
              )}
            </WorkspaceBreadcrumbItem>
            {zoomChain.map((todo, at) => {
              const current = at === zoomChain.length - 1;
              const plain = stripTodoInlineMentions(todo.text);
              const label = plain === "" ? gt`Untitled` : plain;
              return [
                <WorkspaceBreadcrumbSeparator key={`separator-${todo.id}`} />,
                <WorkspaceBreadcrumbItem key={todo.id} current={current} className="max-w-48">
                  {current ? (
                    <h1 className="truncate">{label}</h1>
                  ) : (
                    <button
                      type="button"
                      className="truncate hover:text-foreground"
                      onClick={() => zoom !== null && zoomTo(todoKey(zoom.environmentId, todo.id))}
                    >
                      {label}
                    </button>
                  )}
                </WorkspaceBreadcrumbItem>,
              ];
            })}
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
              <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
                <PopoverTrigger
                  render={<Button size="sm" variant="outline" aria-label={gt`Pick a day`} />}
                >
                  <CalendarIcon />
                  {formatDay(day, today)}
                </PopoverTrigger>
                <PopoverPopup align="end" aria-label={gt`Pick a day`}>
                  <Calendar
                    mode="single"
                    required
                    selected={localDate(day)}
                    defaultMonth={localDate(day)}
                    modifiers={{ marked: daysWithLines }}
                    onSelect={(selected) => {
                      setCalendarOpen(false);
                      selectSearch(isoDay(selected), projectFilter);
                    }}
                  />
                </PopoverPopup>
              </Popover>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt`Next day`}
                onClick={() => selectSearch(shiftDay(day, 1), projectFilter)}
              >
                <ChevronRightIcon />
              </Button>
              {day === today && zoom === null ? null : (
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
              <SelectTrigger
                size="sm"
                aria-label={gt`Filter by project`}
                className={cn("w-44", companion && "hidden")}
              >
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
            {companion ? null : (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={todayPinned ? gt`Unpin Today from sidebar` : gt`Pin Today to sidebar`}
                onClick={togglePinned}
              >
                {todayPinned ? <PinOffIcon /> : <PinIcon />}
              </Button>
            )}
            <Button size="sm" disabled={!canCreate || zoomGone} onClick={appendLine}>
              <PlusIcon />
              <T>New line</T>
            </Button>
            <Menu>
              <MenuTrigger
                render={<Button size="icon-sm" variant="ghost" aria-label={gt`More actions`} />}
              >
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem
                  disabled={rows.length === 0}
                  onClick={() => copyMarkdown(rows.filter((row) => row.depth === 0))}
                >
                  <T>Copy as Markdown</T>
                </MenuItem>
                <MenuItem onClick={copyDayLink}>
                  <T>Copy link</T>
                </MenuItem>
                <MenuSeparator />
                <MenuItem disabled={history.undo.length === 0} onClick={() => runHistory("undo")}>
                  <T>Undo</T>
                </MenuItem>
                <MenuItem disabled={history.redo.length === 0} onClick={() => runHistory("redo")}>
                  <T>Redo</T>
                </MenuItem>
                <MenuSeparator />
                {companion ? null : (
                  <MenuItem onClick={openCompanion}>
                    {isElectron ? <T>Open in companion window</T> : <T>Open in new window</T>}
                  </MenuItem>
                )}
                {companion && isElectron ? (
                  <MenuCheckboxItem
                    checked={companionState?.alwaysOnTop ?? false}
                    onCheckedChange={setCompanionAlwaysOnTop}
                  >
                    <T>Always on top</T>
                  </MenuCheckboxItem>
                ) : null}
                <MenuCheckboxItem checked={fullWidth} onCheckedChange={setFullWidth}>
                  <T>Full width</T>
                </MenuCheckboxItem>
              </MenuPopup>
            </Menu>
          </div>
        </WorkspacePageHeader>
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
          <div
            className={cn(
              "mx-auto flex min-h-full w-full flex-col px-3 py-3",
              !fullWidth && "max-w-4xl",
            )}
          >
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
                        {stripTodoInlineMentions(leftover.todo.text) || gt`Untitled`}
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
            {zoomGone ? (
              <Empty className="my-auto">
                <EmptyHeader>
                  <EmptyTitle>
                    <T>This line was deleted.</T>
                  </EmptyTitle>
                </EmptyHeader>
                <EmptyContent>
                  <Button variant="outline" onClick={() => zoomTo(null)}>
                    <T>Back to the day</T>
                  </Button>
                </EmptyContent>
              </Empty>
            ) : rows.length === 0 && zoom === null ? (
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
                  <ol
                    ref={outlineRef}
                    tabIndex={-1}
                    aria-label={gt`Day outline`}
                    aria-multiselectable
                    className="m-0 list-none p-0 outline-none"
                    onKeyDown={onSelectionKeyDown}
                    onFocus={(event) => {
                      if (event.target !== event.currentTarget) setSelection(null);
                    }}
                  >
                    {rows.map((row) => (
                      <TodoOutlineRow
                        key={row.key}
                        row={row}
                        today={today}
                        now={nowIso}
                        isActive={effectiveActiveRowKey === row.key}
                        selected={selectedKeys.has(row.key)}
                        highlighted={highlightedRowKey === row.key}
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
                        focus={effectiveFocus}
                        onActivate={(target, caret) => activateRow(target.key, caret)}
                        onDeactivate={deactivateRow}
                        onStartDragSelect={(target, startRawOffset, startEditorOffset, event) => {
                          activateRow(target.key, startRawOffset);
                          startPointerDragSelect(target.key, {
                            fromInactive: true,
                            startOffset: startEditorOffset,
                            startX: event.clientX,
                            startY: event.clientY,
                          });
                        }}
                        onWatchCrossRowDrag={(target, event) => {
                          startPointerDragSelect(target.key, {
                            fromInactive: false,
                            startOffset: 0,
                            startX: event.clientX,
                            startY: event.clientY,
                          });
                        }}
                        onRegisterCommit={registerCommit}
                        onClearGoalX={clearGoalX}
                        onCommand={handleCommand}
                        onAddChild={handleAddChild}
                        onCopyItemLink={copyItemLink}
                        onPaste={handlePaste}
                        onHistory={runHistory}
                        onZoom={(target) => zoomTo(target.key)}
                        onSelectTo={(target) => {
                          const focused =
                            activeRowKey ??
                            (document.activeElement instanceof HTMLElement
                              ? document.activeElement.dataset.todoInputKey
                              : undefined);
                          flushActiveDraft();
                          clearGoalX();
                          setActiveRowKey(null);
                          setFocusRequest(null);
                          setSelection((current) => ({
                            anchor: current?.anchor ?? focused ?? target.key,
                            head: target.key,
                          }));
                          outlineRef.current?.focus();
                        }}
                        onTextCommit={(target: OutlineRow, text) => {
                          const nextMentions = syncTodoMentionThreadIds(
                            text,
                            target.todo.text,
                            target.todo.mentionThreadIds,
                          );
                          const mentionsChanged =
                            nextMentions.length !== target.todo.mentionThreadIds.length ||
                            nextMentions.some(
                              (id, idx) => id !== target.todo.mentionThreadIds[idx],
                            );
                          commitChanges([
                            {
                              environmentId: target.environmentId,
                              upsert: {
                                id: target.todo.id,
                                text,
                                ...(mentionsChanged ? { mentionThreadIds: nextMentions } : {}),
                              },
                            },
                          ]);
                        }}
                        onMentionPick={(target, next, threadId) =>
                          commitChanges(
                            [
                              {
                                environmentId: target.environmentId,
                                upsert: {
                                  id: target.todo.id,
                                  text: next.text,
                                  mentionThreadIds: addTodoMention(
                                    target.todo.mentionThreadIds,
                                    threadId,
                                  ),
                                },
                              },
                            ],
                            { focus: { key: target.key, caret: next.caret } },
                          )
                        }
                        onMentionRemove={(target, threadId, nextText, nextCaret) => {
                          const resolvedText =
                            nextText ?? removeInlineTodoMention(target.todo.text, threadId);
                          commitChanges(
                            [
                              {
                                environmentId: target.environmentId,
                                upsert: {
                                  id: target.todo.id,
                                  ...(resolvedText === target.todo.text
                                    ? {}
                                    : { text: resolvedText }),
                                  mentionThreadIds: removeTodoMention(
                                    target.todo.mentionThreadIds,
                                    threadId,
                                  ),
                                },
                              },
                            ],
                            nextCaret === undefined
                              ? {}
                              : { focus: { key: target.key, caret: nextCaret } },
                          );
                        }}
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
                          setActiveRowKey((current) => current ?? key);
                          if (focusRequest?.key === key) setFocusRequest(null);
                          if (search.todo === key) {
                            if (linkedCollapsedAncestors.length > 0) {
                              setCollapsed((current) => {
                                const next = new Set(current);
                                for (const ancestorKey of linkedCollapsedAncestors) {
                                  next.delete(ancestorKey);
                                }
                                return next;
                              });
                            }
                            setHighlightedRowKey(key);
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
            {zoomGone ? null : (
              <>
                <button
                  type="button"
                  aria-label={gt`Add a line`}
                  disabled={!canCreate}
                  onClick={appendLine}
                  className="mt-1 flex min-h-8 cursor-text items-center rounded-md px-1.5 text-left text-sm text-placeholder outline-none hover:text-muted-foreground disabled:cursor-default"
                >
                  <span className="ps-18">
                    {zoom === null ? <T>Write something</T> : <T>Add a child</T>}
                  </span>
                </button>
                <div
                  data-todo-blank-area=""
                  onMouseDown={handleBlankCanvasMouseDown}
                  className={cn("min-h-24 flex-1", canCreate ? "cursor-text" : "cursor-default")}
                />
              </>
            )}
          </div>
        </div>
        {selectedCount === 0 ? null : (
          <div
            role="toolbar"
            aria-label={gt`Selected lines`}
            className="pointer-events-auto absolute inset-x-0 bottom-4 z-30 mx-auto flex w-fit items-center gap-1 rounded-xl border bg-popover p-1 text-sm shadow-lg"
          >
            <span className="px-2 text-muted-foreground tabular-nums">
              {gt`${{ count: selectedCount }} selected`}
            </span>
            <Button size="xs" variant="ghost" onClick={() => runBatch("cycleTodo")}>
              <T>To-do</T>
            </Button>
            <Button size="xs" variant="ghost" onClick={() => runBatch("indent")}>
              <T>Indent</T>
            </Button>
            <Button size="xs" variant="ghost" onClick={() => runBatch("outdent")}>
              <T>Outdent</T>
            </Button>
            <Button size="xs" variant="ghost" onClick={() => runBatch("moveUp")}>
              <T>Move up</T>
            </Button>
            <Button size="xs" variant="ghost" onClick={() => runBatch("moveDown")}>
              <T>Move down</T>
            </Button>
            {day === today ? null : (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  commitChanges(planBatchMoveToDay(rows, selectedKeys, today));
                  setSelection(null);
                }}
              >
                <T>Move to today</T>
              </Button>
            )}
            <Button
              size="xs"
              variant="ghost"
              onClick={() => copyMarkdown(topSelectedRows(rows, selectedKeys))}
            >
              <T>Copy</T>
            </Button>
            <Button size="xs" variant="destructive-outline" onClick={() => runBatch("delete")}>
              <T>Delete</T>
            </Button>
            <Button size="xs" variant="outline" onClick={() => setSelection(null)}>
              <T>Done</T>
            </Button>
          </div>
        )}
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
