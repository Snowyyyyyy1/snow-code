import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  applyPending,
  buildOutline,
  includeUnsavedText,
  leftoverTodos,
  mergeOutlineChanges,
  pendingFor,
  planMoveToDay,
  planOutlineCommand,
  settlePending,
  startPending,
  todoKey,
  type OutlineChange,
  type OutlineCommand,
  type OutlineRow,
  type PendingTodo,
} from "@t3tools/client-runtime/state/todoOutline";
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
import { useGT } from "gt-react-native";
import { useContext, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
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
import { formatDay, TodoRow, type TodoMenuHandlers, type TodoRowInput } from "./TodoRow";

const UNDO_VISIBLE_MS = 6_000;
/** Earlier days the stream adds each time it is scrolled near its end. */
const STREAM_PAGE_DAYS = 3;
const STREAM_LOAD_MARGIN = 600;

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
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectDetail = useSelectWorkspaceDetail();

  const now = DateTime.setZone(DateTime.nowUnsafe(), DateTime.zoneMakeLocal());
  const today = DateTime.formatIsoDate(now);
  const nowIso = DateTime.formatIso(now);
  const day = pickedDay ?? today;
  const shownTodos = applyPending(todosView.todos, pending);
  // Like a journal: the chosen day on top, then each earlier day that has lines, newest first.
  const earlierDays = [
    ...new Set(
      shownTodos
        .filter((scoped) => scoped.todo.parentId === null && scoped.todo.day < day)
        .map((scoped) => scoped.todo.day),
    ),
  ].sort((left, right) => (left < right ? 1 : -1));
  const sections = [day, ...earlierDays.slice(0, earlierLimit)].map((sectionDay) => ({
    day: sectionDay,
    rows: buildOutline(shownTodos, { day: sectionDay, project: null, collapsed }),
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
  const leftovers = day === today ? leftoverTodos(shownTodos, { today, project: null }) : [];
  const projectLabels = new Map(
    projects.map((project) => [`${project.environmentId}|${project.id}`, project.title] as const),
  );

  const showUndo = (notice: UndoNotice) => {
    if (undoTimer.current !== null) clearTimeout(undoTimer.current);
    setUndo(notice);
    undoTimer.current = setTimeout(() => setUndo(null), UNDO_VISIBLE_MS);
  };

  const commit = (input: ReadonlyArray<OutlineChange>, options: { undoable?: boolean } = {}) => {
    const changes = mergeOutlineChanges(input);
    if (changes.length === 0) return;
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
        change.deleteId !== undefined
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
      commit([{ environmentId: row.environmentId, upsert: { id: row.todo.id, text } }]);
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
    if (primaryEnvironmentId === null || !canCreate) return;
    const id = TodoId.make(uuidv4());
    commit([
      {
        environmentId: primaryEnvironmentId,
        upsert: { id, text: "", parentId: null, day },
      },
    ]);
    setFocusRequest({ key: todoKey(primaryEnvironmentId, id), caret: "end" });
  };

  const menuHandlers = (row: OutlineRow): TodoMenuHandlers => ({
    onDelete: () => runCommand("delete", row, { text: row.todo.text, caret: 0 }),
    onToggleTodo: () =>
      commit([
        { environmentId: row.environmentId, upsert: { id: row.todo.id, isTodo: !row.todo.isTodo } },
      ]),
    onConvert: (projectId) => convertToThread(row, projectId),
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
        <View className="flex-row items-center justify-end px-4 pt-1">
          <TodoDayPicker day={day} onPick={goToDay} />
        </View>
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
                  {leftover.todo.text === "" ? gt`Untitled` : leftover.todo.text}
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
            <Text
              accessibilityRole="header"
              className="px-4 pb-1 pt-3 text-sm font-semibold text-foreground-muted"
            >
              {dayLabel(section.day)}
            </Text>
            {section.rows.length === 0 && section.day === day && !todosView.waiting ? (
              <Text className="px-4 py-2 text-sm text-foreground-muted">
                {gt`Nothing written for this day. Tap below to write; the bar above the keyboard indents a line, makes it a to-do, and moves it.`}
              </Text>
            ) : null}
            {section.rows.map((row) => (
              <TodoRow
                key={row.key}
                row={row}
                today={today}
                now={nowIso}
                canEdit={canCreate}
                focusCaret={
                  focusRequest?.key !== row.key
                    ? null
                    : focusRequest.caret === "start"
                      ? 0
                      : focusRequest.caret === "end"
                        ? row.todo.text.length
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
            {canCreate && section.day === day ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Add a line`}
                onPress={appendLine}
                className="min-h-14 justify-start px-4 pt-2"
              >
                <Text className="ps-12 text-base text-foreground-muted">{gt`Write something`}</Text>
              </Pressable>
            ) : null}
          </View>
        ))}
      </ScreenScrollView>
      {day === today || activeRow !== undefined ? null : (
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
              onPress={() => goToDay(today)}
            />
          </View>
        </View>
      )}
      {activeRow === undefined ? null : (
        <TodoKeyboardToolbar
          row={activeRow}
          projects={projectsIn(activeRow)}
          onCommand={(command) => runCommand(command, activeRow, activeInput.current)}
          {...menuHandlers(activeRow)}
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
