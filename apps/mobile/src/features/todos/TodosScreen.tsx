import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  applyPending,
  buildOutline,
  dropMaxDepth,
  dropSlotAtOffset,
  includeUnsavedText,
  leftoverTodos,
  mergeOutlineChanges,
  pendingFor,
  planDropAt,
  planMoveToDay,
  planOutlineCommand,
  settlePending,
  startPending,
  todoKey,
  type OutlineChange,
  type OutlineCommand,
  type OutlineRow,
  type OutlineZoom,
  type PendingTodo,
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
} from "@t3tools/client-runtime/state/todoOutlineEdit";
import {
  addTodoMention,
  removeInlineTodoMention,
  removeTodoMention,
  stripTodoInlineMentions,
} from "@t3tools/client-runtime/state/todoMention";
import { shiftDay } from "@t3tools/client-runtime/state/todoReminders";
import { renderTodoPrompt } from "@t3tools/client-runtime/state/todoThread";
import {
  type EnvironmentId,
  type IsoDate,
  type ProjectId,
  ThreadId,
  TodoId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Clipboard from "expo-clipboard";
import { useGT } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { IconButton } from "../../components/ui/IconButton";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { Toast } from "../../components/ui/Toast";
import { uuidv4 } from "../../lib/uuid";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import { createNewTaskDraft, setComposerDraftText } from "../../state/use-composer-drafts";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { todoEnvironment } from "../../state/todos";
import { useAtomCommand } from "../../state/use-atom-command";
import { TodoDayPicker } from "./TodoDayPicker";
import { TodoKeyboardToolbar } from "./TodoKeyboardToolbar";
import { TodoSelectionBar } from "./TodoSelectionBar";
import {
  formatDay,
  INDENT_PER_LEVEL,
  TodoRow,
  type TodoMenuHandlers,
  type TodoRowInput,
} from "./TodoRow";

const UNDO_VISIBLE_MS = 6_000;
/** Earlier days the stream adds each time it is scrolled near its end. */
const STREAM_PAGE_DAYS = 3;
const STREAM_LOAD_MARGIN = 600;

/** A line being dragged: the slot and depth it would land at, or null while that is refused. */
interface DragState {
  readonly key: string;
  readonly day: IsoDate;
  readonly slot: number | null;
  readonly depth: number | null;
}

const sameDrag = (left: DragState | null, right: DragState | null) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.key === right.key &&
    left.day === right.day &&
    left.slot === right.slot &&
    left.depth === right.depth);

interface UndoNotice {
  readonly environmentId: EnvironmentId;
  readonly ids: ReadonlyArray<TodoId>;
  readonly keys: ReadonlyArray<string>;
}

/**
 * The Today tab: one day's page of notes and to-dos across every connected environment. It edits
 * like the web outline: every line is a field, and the bar above the keyboard runs the commands
 * the web binds to keys.
 */
export function TodosScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environments, isReady } = useEnvironments();
  const environmentIds = environments.map((environment) => environment.environmentId);
  const todosAtom = todoEnvironment.acrossEnvironments(environmentIds);
  const todosView = useAtomValue(todosAtom);
  const registry = useContext(RegistryContext);
  const projects = useProjects();
  const upsert = useAtomCommand(todoEnvironment.upsert, { reportFailure: false });
  const deleteTodo = useAtomCommand(todoEnvironment.delete, { reportFailure: false });
  const restore = useAtomCommand(todoEnvironment.restore, { reportFailure: false });
  const primaryEnvironmentId = environmentIds[0] ?? null;
  const canCreate = useAtomValue(todoEnvironment.upsert.permissionAtom(primaryEnvironmentId));
  const [pickedDay, setPickedDay] = useState<IsoDate | null>(null);
  const [earlierLimit, setEarlierLimit] = useState(STREAM_PAGE_DAYS);
  const [pending, setPending] = useState<ReadonlyMap<string, PendingTodo>>(new Map());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [focusRequest, setFocusRequest] = useState<{
    readonly key: string;
    readonly caret: "start" | "end" | number;
  } | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const activeInput = useRef<TodoRowInput>({ text: "", caret: 0 });
  const [undo, setUndo] = useState<UndoNotice | null>(null);
  const [history, setHistory] = useState<OutlineHistory>(EMPTY_OUTLINE_HISTORY);
  const [zoom, setZoom] = useState<OutlineZoom | null>(null);
  /** Keys of selected lines while selecting; null when not selecting. */
  const [selected, setSelected] = useState<ReadonlySet<string> | null>(null);
  const [draftEpochs, setDraftEpochs] = useState<ReadonlyMap<string, number>>(new Map());
  const [drag, setDrag] = useState<DragState | null>(null);
  /** Measured height of each shown line, by key, for turning a drag offset into a slot. */
  const rowHeights = useRef(new Map<string, number>());
  const [, setMidnightTick] = useState(0);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectDetail = useSelectWorkspaceDetail();

  const now = DateTime.setZone(DateTime.nowUnsafe(), DateTime.zoneMakeLocal());
  const today = DateTime.formatIsoDate(now);
  const nowIso = DateTime.formatIso(now);
  const shownTodos = applyPending(todosView.todos, pending);
  const zoomChain = zoom === null ? [] : outlineAncestors(shownTodos, zoom);
  const zoomGone = zoom !== null && zoomChain.length === 0 && !todosView.waiting;
  const day = zoomChain[0]?.day ?? pickedDay ?? today;
  // Like a journal: the chosen day on top, then each earlier day that has lines, newest first.
  const earlierDays = [
    ...new Set(
      shownTodos
        .filter((scoped) => scoped.todo.parentId === null && scoped.todo.day < day)
        .map((scoped) => scoped.todo.day),
    ),
  ].sort((left, right) => (left < right ? 1 : -1));
  const outlineFor = (sectionDay: IsoDate, todos: typeof shownTodos) =>
    buildOutline(todos, {
      day: sectionDay,
      project: null,
      collapsed,
      zoom: zoomGone ? null : zoom,
    });
  // A zoomed line is a page of its own; the stream of days comes back when it closes.
  const sectionDays = zoom === null ? [day, ...earlierDays.slice(0, earlierLimit)] : [day];
  const sections = zoomGone
    ? []
    : sectionDays.map((sectionDay) => ({
        day: sectionDay,
        rows: outlineFor(sectionDay, shownTodos),
      }));
  const rows = sections.flatMap((section) => section.rows);
  const dayLabel = (sectionDay: IsoDate) =>
    sectionDay === today
      ? gt({ context: "day heading" })`Today`
      : sectionDay === shiftDay(today, -1)
        ? gt({ context: "day heading" })`Yesterday`
        : sectionDay === shiftDay(today, 1)
          ? gt({ context: "day heading" })`Tomorrow`
          : formatDay(sectionDay, today);
  const leftovers =
    day === today && zoom === null ? leftoverTodos(shownTodos, { today, project: null }) : [];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-renders at local midnight so an open Today tab moves to the new day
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
  const projectLabels = new Map(
    projects.map((project) => [`${project.environmentId}|${project.id}`, project.title] as const),
  );

  const showUndo = (notice: UndoNotice) => {
    if (undoTimer.current !== null) clearTimeout(undoTimer.current);
    setUndo(notice);
    undoTimer.current = setTimeout(() => setUndo(null), UNDO_VISIBLE_MS);
  };

  const commit = (
    input: ReadonlyArray<OutlineChange>,
    options: { undoable?: boolean; history?: OutlineHistoryMode } = {},
  ) => {
    const changes = mergeOutlineChanges(input);
    if (changes.length === 0) return;
    const inverse = invertChanges(changes, shownTodos);
    setHistory((current) => recordOutlineStep(current, options.history ?? "edit", inverse));
    const nowIso = DateTime.formatIso(DateTime.nowUnsafe());
    const sent = changes.map((change) => [change, pendingFor(change, shownTodos, nowIso)] as const);
    setPending((current) =>
      startPending(
        current,
        sent.flatMap(([, entries]) => entries),
      ),
    );
    for (const [change, entries] of sent) {
      const keys = entries.map(([key]) => key);
      const request =
        change.restore !== undefined
          ? restore({
              environmentId: change.environmentId,
              input: { ids: change.restore.map((todo) => todo.id) },
            })
          : change.deleteId !== undefined
            ? deleteTodo({ environmentId: change.environmentId, input: { id: change.deleteId } })
            : upsert({ environmentId: change.environmentId, input: change.upsert! });
      void request.then((result) => {
        setPending((current) =>
          settlePending(current, keys, result._tag === "Success", registry.get(todosAtom).todos),
        );
        if (result._tag !== "Success" || change.deleteId === undefined || !options.undoable) return;
        if (!("deletedIds" in result.value)) return;
        const ids = result.value.deletedIds;
        showUndo({
          environmentId: change.environmentId,
          ids,
          keys: ids.map((id) => todoKey(change.environmentId, id)),
        });
      });
    }
  };

  const runCommand = (command: OutlineCommand, row: OutlineRow, input: TodoRowInput) => {
    // Commands stay inside the line's own day, as on the web page.
    const section = sections.find((candidate) =>
      candidate.rows.some((sectionRow) => sectionRow.key === row.key),
    );
    if (section === undefined) return;
    const plan = planOutlineCommand(command, row.key, {
      rows: section.rows,
      todos: shownTodos,
      newId: () => TodoId.make(uuidv4()),
      text: input.text,
      caret: input.caret,
      day: section.day,
    });
    const withText =
      command === "delete" || command === "removeEmpty"
        ? plan
        : includeUnsavedText(plan, row, input.text);
    commit(withText.changes, { undoable: command === "delete" });
    if (withText.collapsed !== undefined) {
      toggleCollapsed(withText.collapsed.key, withText.collapsed.value);
    }
    if (withText.focus !== null) setFocusRequest(withText.focus);
  };

  const activeRowNow = () => rows.find((row) => row.key === activeKey);

  const runHistory = (mode: "undo" | "redo") => {
    const editing = activeRowNow();
    // Unsaved typing is undone first, as one step, as on the web.
    if (
      mode === "undo" &&
      editing !== undefined &&
      activeInput.current.text !== editing.todo.text
    ) {
      setDraftEpochs((current) =>
        new Map(current).set(editing.key, (current.get(editing.key) ?? 0) + 1),
      );
      activeInput.current = { text: editing.todo.text, caret: editing.todo.text.length };
      return;
    }
    const taken = takeOutlineStep(history, mode);
    if (taken === null) return;
    setHistory(taken.history);
    commit(taken.step, { history: mode });
  };

  const pasteInto = (
    row: OutlineRow,
    input: TodoRowInput,
    lines: Parameters<typeof planPaste>[2],
  ) => {
    const section = sections.find((candidate) =>
      candidate.rows.some((sectionRow) => sectionRow.key === row.key),
    );
    if (section === undefined) return;
    const plan = planPaste(
      row.key,
      {
        rows: section.rows,
        todos: shownTodos,
        newId: () => TodoId.make(uuidv4()),
        text: input.text,
        caret: input.caret,
        day: section.day,
      },
      lines,
    );
    if (plan === null) return;
    commit(plan.changes);
    if (plan.focus !== null) setFocusRequest(plan.focus);
  };

  const selectedKeys = selected ?? new Set<string>();
  const runBatch = (command: OutlineBatchCommand) => {
    const changes: OutlineChange[] = [];
    for (const section of sections) {
      const keys = new Set(
        section.rows.filter((row) => selectedKeys.has(row.key)).map((row) => row.key),
      );
      if (keys.size === 0) continue;
      changes.push(
        ...planBatch(command, keys, {
          rows: section.rows,
          todos: shownTodos,
          newId: () => TodoId.make(uuidv4()),
          day: section.day,
          now: nowIso,
          rebuild: (todos) => outlineFor(section.day, todos),
        }),
      );
    }
    commit(changes);
    if (command === "delete") setSelected(null);
  };

  const copyMarkdown = (roots: ReadonlyArray<OutlineRow>) => {
    void Clipboard.setStringAsync(outlineMarkdown(shownTodos, roots)).catch(() => undefined);
  };

  const zoomTo = (target: OutlineZoom | null) => {
    setSelected(null);
    setZoom(target);
  };

  const toggleCollapsed = (key: string, value: boolean) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (value) next.add(key);
      else next.delete(key);
      return next;
    });

  const endEditing = (row: OutlineRow, text: string) => {
    setActiveKey((current) => (current === row.key ? null : current));
    if (text !== row.todo.text) {
      commit([
        {
          environmentId: row.environmentId,
          upsert: {
            id: row.todo.id,
            text,
            ...(row.todo.mentionThreadIds.length > 0
              ? { mentionThreadIds: row.todo.mentionThreadIds }
              : {}),
          },
        },
      ]);
    }
  };

  const convertToThread = (row: OutlineRow, projectId: ProjectId) => {
    const project = projects.find(
      (candidate) => candidate.environmentId === row.environmentId && candidate.id === projectId,
    );
    if (project === undefined) return;
    const environmentTodos = shownTodos
      .filter((scoped) => scoped.environmentId === row.environmentId)
      .map((scoped) => scoped.todo);
    const draftKey = createNewTaskDraft({ environmentId: row.environmentId, projectId });
    setComposerDraftText(
      draftKey,
      renderTodoPrompt(environmentTodos, row.todo.id, { includeAncestors: false }),
    );
    // The draft is created with this id when sent, so the to-do follows the thread from its first turn.
    const threadId = ThreadId.make(uuidv4());
    commit([
      { environmentId: row.environmentId, upsert: { id: row.todo.id, threadId, projectId } },
    ]);
    selectDetail({
      name: "Thread",
      params: { draft: { draftId: draftKey, threadId, title: project.title } },
    });
  };

  const goToDay = (picked: IsoDate) => {
    setPickedDay(picked === today ? null : picked);
    setEarlierLimit(STREAM_PAGE_DAYS);
  };

  const appendLine = () => {
    const environmentId = zoom?.environmentId ?? primaryEnvironmentId;
    if (environmentId === null || !canCreate || zoomGone) return;
    const id = TodoId.make(uuidv4());
    commit([
      {
        environmentId,
        upsert: { id, text: "", parentId: zoom?.id ?? null, day },
      },
    ]);
    setFocusRequest({ key: todoKey(environmentId, id), caret: "end" });
  };

  const menuHandlers = (row: OutlineRow): TodoMenuHandlers => ({
    onDelete: () => runCommand("delete", row, { text: row.todo.text, caret: 0 }),
    onToggleTodo: () =>
      commit([
        { environmentId: row.environmentId, upsert: { id: row.todo.id, isTodo: !row.todo.isTodo } },
      ]),
    onConvert: (projectId) => convertToThread(row, projectId),
    onZoom: () => zoomTo({ environmentId: row.environmentId, id: row.todo.id }),
    onSelect: () => {
      KeyboardController.dismiss();
      setSelected(new Set([row.key]));
    },
    onSchedule: (patch) => {
      // A reminder rings as a local notification; ask while the choice is fresh.
      if (patch.remindAt != null) {
        void Effect.runPromiseExit(requestAgentNotificationPermission);
      }
      commit([
        patch.day === undefined
          ? {
              environmentId: row.environmentId,
              upsert: { id: row.todo.id, remindAt: patch.remindAt ?? null },
            }
          : planMoveToDay(row.environmentId, row.todo, patch.day),
      ]);
    },
  });
  const projectsIn = (row: OutlineRow) =>
    projects.filter((project) => project.environmentId === row.environmentId);
  const activeRow = rows.find((row) => row.key === activeKey);

  // A drag stays inside its own day section, so the slot and depth come from that section's rows.
  const sectionOf = (key: string) =>
    sections.find((section) => section.rows.some((row) => row.key === key));
  const dragTarget = (key: string, translationX: number, translationY: number) => {
    const section = sectionOf(key);
    const active = section?.rows.find((row) => row.key === key);
    if (section === undefined || active === undefined) return null;
    const slot = dropSlotAtOffset(section.rows, rowHeights.current, key, translationY);
    if (slot === null) return null;
    const maxDepth = dropMaxDepth(section.rows, shownTodos, key, slot);
    const depth =
      maxDepth === null
        ? null
        : Math.min(
            Math.max(active.depth + Math.round(translationX / INDENT_PER_LEVEL), 0),
            maxDepth,
          );
    return { day: section.day, slot, depth };
  };
  const startDrag = (key: string) => {
    const section = sectionOf(key);
    if (section === undefined) return;
    setDrag({ key, day: section.day, slot: null, depth: null });
  };
  const moveDrag = (key: string, translationX: number, translationY: number) => {
    const target = dragTarget(key, translationX, translationY);
    const next = target === null ? null : { key, ...target };
    setDrag((current) => (sameDrag(current, next) ? current : next));
  };
  const endDrag = (key: string, translationX: number, translationY: number, cancelled: boolean) => {
    setDrag(null);
    const target = cancelled ? null : dragTarget(key, translationX, translationY);
    const section = sectionOf(key);
    const row = section?.rows.find((candidate) => candidate.key === key);
    if (section === undefined || row === undefined || target === null || target.depth === null) {
      return;
    }
    const plan = planDropAt(section.rows, shownTodos, key, target.slot, target.depth);
    if (plan === null) return;
    // The dragged line's typed text moves with it, so the drop never loses unsaved typing.
    const editing = activeKey === key;
    const text = editing ? activeInput.current.text : row.todo.text;
    commit(includeUnsavedText({ changes: [plan], focus: null }, row, text).changes);
    if (editing) setFocusRequest({ key, caret: activeInput.current.caret });
  };
  const dropMarker = (section: (typeof sections)[number], at: number) => {
    if (drag === null || drag.day !== section.day || drag.slot === null || drag.depth === null) {
      return null;
    }
    if (drag.slot === at) return { edge: "top" as const, depth: drag.depth };
    if (drag.slot === section.rows.length && at === section.rows.length - 1) {
      return { edge: "bottom" as const, depth: drag.depth };
    }
    return null;
  };

  if (isReady && environments.length === 0) {
    return (
      <EmptyState
        variant="plain"
        title={gt`No environment connected`}
        detail={gt`Connect an environment to see its to-dos.`}
      />
    );
  }

  return (
    <View className="flex-1 bg-screen">
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        scrollEnabled={drag === null}
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{ paddingBottom: insets.bottom + 120 }}
        scrollEventThrottle={200}
        onScroll={({ nativeEvent }) => {
          const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
          const nearEnd =
            contentOffset.y + layoutMeasurement.height > contentSize.height - STREAM_LOAD_MARGIN;
          if (nearEnd && earlierLimit < earlierDays.length) {
            setEarlierLimit((current) => current + STREAM_PAGE_DAYS);
          }
        }}
      >
        <View className="flex-row items-center px-2 pt-1">
          <IconButton
            icon="arrow.uturn.backward"
            accessibilityLabel={gt`Undo`}
            disabled={history.undo.length === 0}
            onPress={() => runHistory("undo")}
          />
          <IconButton
            icon="arrow.uturn.forward"
            accessibilityLabel={gt`Redo`}
            disabled={history.redo.length === 0}
            onPress={() => runHistory("redo")}
          />
          <Menu
            title={dayLabel(day)}
            actions={[
              { id: "select", title: gt`Select lines`, image: "checkmark.circle" },
              { id: "markdown", title: gt`Copy as Markdown`, image: "doc.on.doc" },
            ]}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === "select") setSelected(new Set());
              if (nativeEvent.event === "markdown") {
                copyMarkdown(sections[0]?.rows.filter((row) => row.depth === 0) ?? []);
              }
            }}
          >
            <View
              accessibilityRole="button"
              accessibilityLabel={gt`More actions`}
              className="size-12 items-center justify-center"
            >
              <SymbolView name="ellipsis.circle" size={20} tintColorClassName="accent-icon" />
            </View>
          </Menu>
          <View className="flex-1" />
          <TodoDayPicker
            day={day}
            onPick={(picked) => {
              zoomTo(null);
              goToDay(picked);
            }}
          />
        </View>
        {zoom === null ? null : (
          <View
            accessibilityRole="toolbar"
            accessibilityLabel={gt`Location`}
            className="flex-row flex-wrap items-center gap-x-1 px-4 pb-1"
          >
            <Pressable accessibilityRole="button" hitSlop={6} onPress={() => zoomTo(null)}>
              <Text className="text-sm text-primary-text">{dayLabel(day)}</Text>
            </Pressable>
            {zoomChain.map((todo, at) => {
              const current = at === zoomChain.length - 1;
              const plain = stripTodoInlineMentions(todo.text);
              const label = plain === "" ? gt`Untitled` : plain;
              return (
                <View key={todo.id} className="max-w-full flex-row items-center gap-x-1">
                  <Text className="text-sm text-foreground-muted">›</Text>
                  {current ? (
                    <Text className="text-sm font-semibold text-foreground" numberOfLines={1}>
                      {label}
                    </Text>
                  ) : (
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={6}
                      onPress={() => zoomTo({ environmentId: zoom.environmentId, id: todo.id })}
                    >
                      <Text className="text-sm text-primary-text" numberOfLines={1}>
                        {label}
                      </Text>
                    </Pressable>
                  )}
                </View>
              );
            })}
          </View>
        )}
        {zoomGone ? (
          <View className="items-start gap-3 px-4 py-6">
            <Text className="text-base text-foreground-muted">{gt`This line was deleted.`}</Text>
            <Button
              label={gt`Back to the day`}
              tone="secondary"
              size="compact"
              onPress={() => zoomTo(null)}
            />
          </View>
        ) : null}
        {todosView.failedEnvironmentIds.length > 0 ? (
          <View className="px-4 pb-2">
            <Text className="text-sm text-danger-foreground">
              {gt`Some servers could not send their to-dos.`}
            </Text>
          </View>
        ) : null}
        {leftovers.length === 0 ? null : (
          <View
            accessibilityLabel={gt`Left over from earlier days`}
            className="mx-4 mb-3 gap-1 rounded-xl bg-subtle px-3 py-2"
          >
            <Text className="text-xs font-medium text-foreground-muted">
              {gt`Left over from earlier days`}
            </Text>
            {leftovers.map((leftover) => (
              <View key={leftover.key} className="min-h-10 flex-row items-center gap-2">
                <Text className="flex-1 text-base text-foreground" numberOfLines={1}>
                  {stripTodoInlineMentions(leftover.todo.text) || gt`Untitled`}
                </Text>
                <Text className="text-xs tabular-nums text-foreground-muted">
                  {formatDay(leftover.day, today)}
                </Text>
                <Button
                  label={gt`Move to today`}
                  tone="secondary"
                  size="compact"
                  disabled={!canCreate}
                  onPress={() =>
                    commit([planMoveToDay(leftover.environmentId, leftover.todo, today)])
                  }
                />
              </View>
            ))}
          </View>
        )}
        {sections.map((section) => (
          <View key={section.day} accessibilityLabel={dayLabel(section.day)} className="pb-2">
            {zoom === null ? (
              <Pressable
                accessibilityRole="header"
                accessibilityHint={gt`Opens this day on its own`}
                disabled={section.day === day}
                onPress={() => goToDay(section.day)}
              >
                <Text className="px-4 pb-1 pt-3 text-sm font-semibold text-foreground-muted">
                  {dayLabel(section.day)}
                </Text>
              </Pressable>
            ) : null}
            {section.rows.length === 0 && section.day === day && !todosView.waiting ? (
              <Text className="px-4 py-2 text-sm text-foreground-muted">
                {gt`Nothing written for this day. Tap below to write; the bar above the keyboard indents a line, makes it a to-do, and moves it.`}
              </Text>
            ) : null}
            {section.rows.map((row, at) => (
              <TodoRow
                key={row.key}
                row={row}
                dragging={drag?.key === row.key}
                drop={dropMarker(section, at)}
                onHeight={(height) => rowHeights.current.set(row.key, height)}
                onDragStart={() => startDrag(row.key)}
                onDragMove={(translationX, translationY) =>
                  moveDrag(row.key, translationX, translationY)
                }
                onDragEnd={(translationX, translationY, cancelled) =>
                  endDrag(row.key, translationX, translationY, cancelled)
                }
                today={today}
                now={nowIso}
                canEdit={canCreate}
                focusCaret={
                  focusRequest?.key !== row.key
                    ? null
                    : focusRequest.caret === "start"
                      ? 0
                      : focusRequest.caret === "end"
                        ? stripTodoInlineMentions(row.todo.text).length
                        : focusRequest.caret
                }
                onFocused={(input) => {
                  activeInput.current = input;
                  setActiveKey(row.key);
                  setFocusRequest((current) => (current?.key === row.key ? null : current));
                }}
                onInput={(input) => {
                  activeInput.current = input;
                }}
                onBlurred={(text) => endEditing(row, text)}
                onCommand={(command, input) => runCommand(command, row, input)}
                onPaste={(input, lines) => pasteInto(row, input, lines)}
                onMentionPick={(input, threadId) => {
                  commit([
                    {
                      environmentId: row.environmentId,
                      upsert: {
                        id: row.todo.id,
                        text: input.text,
                        mentionThreadIds: addTodoMention(row.todo.mentionThreadIds, threadId),
                      },
                    },
                  ]);
                  setFocusRequest({ key: row.key, caret: input.caret });
                }}
                onMentionRemove={(threadId) => {
                  const nextText = removeInlineTodoMention(row.todo.text, threadId);
                  commit([
                    {
                      environmentId: row.environmentId,
                      upsert: {
                        id: row.todo.id,
                        ...(nextText === row.todo.text ? {} : { text: nextText }),
                        mentionThreadIds: removeTodoMention(row.todo.mentionThreadIds, threadId),
                      },
                    },
                  ]);
                }}
                onOpenMention={(threadId) =>
                  selectDetail({
                    name: "Thread",
                    params: {
                      environmentId: String(row.environmentId),
                      threadId: String(threadId),
                    },
                  })
                }
                selecting={selected !== null}
                selected={selectedKeys.has(row.key)}
                onToggleSelected={() =>
                  setSelected((current) => {
                    const next = new Set(current);
                    if (next.has(row.key)) next.delete(row.key);
                    else next.add(row.key);
                    return next;
                  })
                }
                draftEpoch={draftEpochs.get(row.key) ?? 0}
                projectLabel={
                  row.todo.projectId === null
                    ? null
                    : (projectLabels.get(`${row.environmentId}|${row.todo.projectId}`) ?? null)
                }
                onToggleComplete={() =>
                  commit([
                    {
                      environmentId: row.environmentId,
                      upsert: { id: row.todo.id, completed: row.todo.completedAt === null },
                    },
                  ])
                }
                onToggleCollapsed={() => toggleCollapsed(row.key, !row.collapsed)}
                projects={projectsIn(row)}
                {...menuHandlers(row)}
                onOpenThread={() => {
                  if (row.todo.threadId === null) return;
                  selectDetail({
                    name: "Thread",
                    params: {
                      environmentId: String(row.environmentId),
                      threadId: String(row.todo.threadId),
                    },
                  });
                }}
              />
            ))}
            {canCreate && section.day === day && selected === null ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Add a line`}
                onPress={appendLine}
                className="min-h-14 justify-start px-4 pt-2"
              >
                <Text className="ps-12 text-base text-foreground-muted">
                  {zoom === null ? gt`Write something` : gt`Add a child`}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ))}
      </ScreenScrollView>
      {(day === today && zoom === null) || activeRow !== undefined || selected !== null ? null : (
        <View
          className="absolute inset-x-0 items-center"
          style={{ bottom: insets.bottom + 96 }}
          pointerEvents="box-none"
        >
          {/* Button aligns itself to the start, so a wrapper centers it. */}
          <View>
            <Button
              label={gt`Back to today`}
              tone="secondary"
              size="compact"
              onPress={() => {
                zoomTo(null);
                goToDay(today);
              }}
            />
          </View>
        </View>
      )}
      {activeRow === undefined ? null : (
        <TodoKeyboardToolbar
          row={activeRow}
          projects={projectsIn(activeRow)}
          onCommand={(command) => runCommand(command, activeRow, activeInput.current)}
          canRedo={history.redo.length > 0}
          onHistory={runHistory}
          {...menuHandlers(activeRow)}
        />
      )}
      {selected === null ? null : (
        <TodoSelectionBar
          count={selected.size}
          bottom={insets.bottom + 84}
          showMoveToToday={sections.some((section) => section.day !== today)}
          onBatch={runBatch}
          onMoveToToday={() => {
            commit(planBatchMoveToDay(rows, selectedKeys, today));
            setSelected(null);
          }}
          onCopy={() => copyMarkdown(topSelectedRows(rows, selectedKeys))}
          onDone={() => setSelected(null)}
        />
      )}
      {undo === null ? null : (
        <View
          className="absolute inset-x-4 z-[100]"
          style={{ bottom: insets.bottom + 72 }}
          pointerEvents="box-none"
        >
          <Toast
            message={gt`Line deleted`}
            action={{
              label: gt`Undo`,
              onPress: () => {
                setUndo(null);
                void restore({ environmentId: undo.environmentId, input: { ids: undo.ids } }).then(
                  () =>
                    setPending((current) => {
                      const next = new Map(current);
                      for (const key of undo.keys) next.delete(key);
                      return next;
                    }),
                );
              },
            }}
            dismissMode="swipe"
            onDismiss={() => setUndo(null)}
          />
        </View>
      )}
    </View>
  );
}
