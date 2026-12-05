import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  applyPending,
  buildOutline,
  leftoverTodos,
  mergeOutlineChanges,
  pendingFor,
  planMoveToDay,
  planOutlineCommand,
  settlePending,
  startPending,
  todoKey,
  type OutlineChange,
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
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { IconButton } from "../../components/ui/IconButton";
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
import { formatDay, TodoRow, type TodoMenuCommand } from "./TodoRow";

const UNDO_VISIBLE_MS = 6_000;

interface UndoNotice {
  readonly environmentId: EnvironmentId;
  readonly ids: ReadonlyArray<TodoId>;
  readonly keys: ReadonlyArray<string>;
}

/** The Today tab: one day's page of notes and to-dos across every connected environment. */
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
  const [pending, setPending] = useState<ReadonlyMap<string, PendingTodo>>(new Map());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [newText, setNewText] = useState("");
  const [undo, setUndo] = useState<UndoNotice | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectDetail = useSelectWorkspaceDetail();

  const now = DateTime.setZone(DateTime.nowUnsafe(), DateTime.zoneMakeLocal());
  const today = DateTime.formatIsoDate(now);
  const nowIso = DateTime.formatIso(now);
  const day = pickedDay ?? today;
  const shownTodos = applyPending(todosView.todos, pending);
  const rows = buildOutline(shownTodos, { day, project: null, collapsed });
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

  const run = (command: TodoMenuCommand | "split", row: OutlineRow, text: string) => {
    const plan = planOutlineCommand(command, row.key, {
      rows,
      todos: shownTodos,
      newId: () => TodoId.make(uuidv4()),
      text,
      caret: text.length,
      day,
    });
    const withText =
      command === "delete" || text === row.todo.text
        ? plan.changes
        : [
            { environmentId: row.environmentId, upsert: { id: row.todo.id, text } },
            ...plan.changes,
          ];
    commit(withText, { undoable: command === "delete" });
    if (plan.collapsed !== undefined) toggleCollapsed(plan.collapsed.key, plan.collapsed.value);
    if (command === "split") setEditingKey(plan.focus?.key ?? null);
  };

  const toggleCollapsed = (key: string, value: boolean) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (value) next.add(key);
      else next.delete(key);
      return next;
    });

  const endEditing = (row: OutlineRow, text: string) => {
    if (editingKey === row.key) setEditingKey(null);
    // A line left empty with nothing under it was never meant to be kept.
    if (text.trim() === "" && row.childCount === 0) {
      commit([{ environmentId: row.environmentId, deleteId: row.todo.id }]);
      return;
    }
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

  const createTodo = () => {
    const text = newText.trim();
    if (text === "" || primaryEnvironmentId === null || !canCreate) return;
    commit([
      {
        environmentId: primaryEnvironmentId,
        upsert: {
          id: TodoId.make(uuidv4()),
          text,
          parentId: null,
          day,
        },
      },
    ]);
    setNewText("");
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
        contentContainerStyle={{ paddingBottom: insets.bottom + 120 }}
      >
        <View className="gap-3 px-4 pb-2 pt-3">
          <View className="flex-row items-center gap-1">
            <IconButton
              icon="chevron.left"
              accessibilityLabel={gt`Previous day`}
              onPress={() => setPickedDay(shiftDay(day, -1))}
            />
            <Text className="flex-1 text-center text-base font-semibold text-foreground">
              {formatDay(day, today)}
            </Text>
            <IconButton
              icon="chevron.right"
              accessibilityLabel={gt`Next day`}
              onPress={() => setPickedDay(shiftDay(day, 1))}
            />
          </View>
          {day === today ? null : (
            <Button
              label={gt`Back to today`}
              tone="secondary"
              size="compact"
              onPress={() => setPickedDay(null)}
            />
          )}
          <AppTextInput
            value={newText}
            onChangeText={setNewText}
            editable={canCreate}
            placeholder={gt`Write a to-do`}
            returnKeyType="done"
            submitBehavior="blurAndSubmit"
            onSubmitEditing={createTodo}
            className="rounded-xl bg-subtle px-3 py-2.5 text-base text-foreground"
          />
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
        {rows.length === 0 && !todosView.waiting ? (
          <EmptyState
            variant="plain"
            title={gt`Nothing written for this day`}
            detail={gt`Long-press a line to make it a to-do, move it to another day, or indent it. Swipe left to delete.`}
          />
        ) : (
          rows.map((row) => (
            <TodoRow
              key={row.key}
              row={row}
              today={today}
              now={nowIso}
              editing={editingKey === row.key}
              canEdit={canCreate}
              projectLabel={
                row.todo.projectId === null
                  ? null
                  : (projectLabels.get(`${row.environmentId}|${row.todo.projectId}`) ?? null)
              }
              onStartEditing={() => setEditingKey(row.key)}
              onSubmit={(text) => run("split", row, text)}
              onEndEditing={(text) => endEditing(row, text)}
              onToggleComplete={() =>
                commit([
                  {
                    environmentId: row.environmentId,
                    upsert: { id: row.todo.id, completed: row.todo.completedAt === null },
                  },
                ])
              }
              onToggleTodo={() =>
                commit([
                  {
                    environmentId: row.environmentId,
                    upsert: { id: row.todo.id, isTodo: !row.todo.isTodo },
                  },
                ])
              }
              onToggleCollapsed={() => toggleCollapsed(row.key, !row.collapsed)}
              onCommand={(command) => run(command, row, row.todo.text)}
              projects={projects.filter((project) => project.environmentId === row.environmentId)}
              onConvert={(projectId) => convertToThread(row, projectId)}
              onSchedule={(patch) => {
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
              }}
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
          ))
        )}
      </ScreenScrollView>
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
