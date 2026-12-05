import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const TodoId = TrimmedNonEmptyString.pipe(Schema.brand("TodoId"));
export type TodoId = typeof TodoId.Type;

/** A calendar day in the user's own time zone. */
export const IsoDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
export type IsoDate = typeof IsoDate.Type;

/** A `@t3tools/shared/pinOrderKey` key without its leading tier; siblings sort by it. */
export const TodoOrderKey = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-z]*[b-z]$/),
);

export const TODO_TEXT_MAX_LENGTH = 4_000;
export const TODO_NOTES_MAX_LENGTH = 20_000;
const TodoText = Schema.String.check(Schema.isMaxLength(TODO_TEXT_MAX_LENGTH));
const TodoNotes = Schema.String.check(Schema.isMaxLength(TODO_NOTES_MAX_LENGTH));

/** Only a thread's own completion may be undone by that thread unsettling. */
export const TodoCompletedBy = Schema.Literals(["user", "thread"]);
export type TodoCompletedBy = typeof TodoCompletedBy.Type;

export const Todo = Schema.Struct({
  id: TodoId,
  parentId: Schema.NullOr(TodoId),
  orderKey: TodoOrderKey,
  text: TodoText,
  notes: Schema.NullOr(TodoNotes),
  /** Belongs to the same environment as the to-do. */
  projectId: Schema.NullOr(ProjectId),
  /** The day page the line is on. A child is always on its top-level ancestor's day. */
  day: IsoDate,
  /** A to-do has a checkbox; any other line is plain text and is never completed. */
  isTodo: Schema.Boolean,
  remindAt: Schema.NullOr(IsoDateTime),
  reminderFiredAt: Schema.NullOr(IsoDateTime),
  /** The only completion state. Whether a to-do is in progress comes from its thread. */
  completedAt: Schema.NullOr(IsoDateTime),
  completedBy: Schema.NullOr(TodoCompletedBy),
  threadId: Schema.NullOr(ThreadId),
  /** Threads this line mentions. Only `threadId` completes the to-do; a mention never does. */
  mentionThreadIds: Schema.Array(ThreadId),
  autoComplete: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Todo = typeof Todo.Type;

/**
 * Creates the to-do when `id` is new; otherwise changes only the fields given.
 * A new `parentId` without `orderKey` places the to-do after its new siblings.
 */
export const TodoUpsertInput = Schema.Struct({
  id: TodoId,
  parentId: Schema.optionalKey(Schema.NullOr(TodoId)),
  orderKey: Schema.optionalKey(TodoOrderKey),
  text: Schema.optionalKey(TodoText),
  notes: Schema.optionalKey(Schema.NullOr(TodoNotes)),
  projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
  /**
   * Moves a top-level line and everything under it to another day. A new top-level line needs
   * one; a line placed under a parent takes the parent's day instead.
   */
  day: Schema.optionalKey(IsoDate),
  /** Turning a to-do into plain text also clears its completion. */
  isTodo: Schema.optionalKey(Schema.Boolean),
  /** A changed time fires again even if the earlier one already fired. */
  remindAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  completed: Schema.optionalKey(Schema.Boolean),
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  mentionThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  autoComplete: Schema.optionalKey(Schema.Boolean),
});
export type TodoUpsertInput = typeof TodoUpsertInput.Type;

/** Deletes the to-do and everything under it. `todos.restore` undoes it for a short while. */
export const TodoDeleteInput = Schema.Struct({ id: TodoId });
export type TodoDeleteInput = typeof TodoDeleteInput.Type;
export const TodoDeleteResult = Schema.Struct({ deletedIds: Schema.Array(TodoId) });
export type TodoDeleteResult = typeof TodoDeleteResult.Type;

/** Pass a delete's `deletedIds`. A restored to-do whose parent is gone becomes top-level. */
export const TodoRestoreInput = Schema.Struct({ ids: Schema.Array(TodoId) });
export type TodoRestoreInput = typeof TodoRestoreInput.Type;
export const TodoRestoreResult = Schema.Struct({ restoredIds: Schema.Array(TodoId) });
export type TodoRestoreResult = typeof TodoRestoreResult.Type;

export const TodosSubscribeInput = Schema.Struct({});

export const TodosSnapshot = Schema.TaggedStruct("snapshot", { todos: Schema.Array(Todo) });
export type TodosSnapshot = typeof TodosSnapshot.Type;
export const TodosChange = Schema.TaggedStruct("changed", {
  todos: Schema.Array(Todo),
  removed: Schema.Array(TodoId),
});
/** `todos.subscribe` sends the whole list first, then only what changed. */
export const TodosUpdate = Schema.Union([TodosSnapshot, TodosChange]);
export type TodosUpdate = typeof TodosUpdate.Type;

export class TodoError extends Schema.TaggedError<TodoError>()("TodoError", {
  reason: Schema.Literals([
    "not-found",
    "already-exists",
    "parent-not-found",
    "cycle",
    "order-key-exhausted",
    "invalid-remind-at",
    "day-required",
    "persistence",
  ]),
  todoId: Schema.optional(TodoId),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "not-found":
        return "The to-do does not exist.";
      case "already-exists":
        return "A to-do with this id already exists or was just deleted.";
      case "parent-not-found":
        return "The parent to-do does not exist.";
      case "cycle":
        return "A to-do cannot move under itself.";
      case "order-key-exhausted":
        return "Could not place the to-do after its siblings.";
      case "invalid-remind-at":
        return "The reminder time is not a valid date and time.";
      case "day-required":
        return "A new top-level line needs a day.";
      case "persistence":
        return "Could not read or write to-dos.";
    }
  }
}

/** The list after `update`, in no particular order; use `flattenTodoTree` to show it. */
export function applyTodosUpdate(
  todos: ReadonlyArray<Todo> | undefined,
  update: TodosUpdate,
): ReadonlyArray<Todo> {
  if (update._tag === "snapshot") return update.todos;
  const byId = new Map((todos ?? []).map((todo) => [todo.id, todo]));
  for (const id of update.removed) byId.delete(id);
  for (const todo of update.todos) byId.set(todo.id, todo);
  return [...byId.values()];
}

const compareSiblings = (left: Todo, right: Todo) =>
  left.orderKey < right.orderKey
    ? -1
    : left.orderKey > right.orderKey
      ? 1
      : left.id < right.id
        ? -1
        : left.id > right.id
          ? 1
          : 0;

export interface TodoTreeRow {
  readonly todo: Todo;
  readonly depth: number;
  readonly childCount: number;
  /** Progress counts only children that are to-dos, not plain lines. */
  readonly todoChildCount: number;
  readonly completedChildCount: number;
}

/**
 * Rows in outline order: each to-do before its children, siblings by `orderKey`.
 * A to-do whose parent is missing shows at the top level. `collapsed` hides children.
 */
export function flattenTodoTree(
  todos: ReadonlyArray<Todo>,
  collapsed: ReadonlySet<TodoId> = new Set(),
): ReadonlyArray<TodoTreeRow> {
  const ids = new Set(todos.map((todo) => todo.id));
  const children = new Map<TodoId | null, Todo[]>();
  for (const todo of todos) {
    const parent = todo.parentId !== null && ids.has(todo.parentId) ? todo.parentId : null;
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [todo]);
    else siblings.push(todo);
  }
  const rows: TodoTreeRow[] = [];
  const visit = (parent: TodoId | null, depth: number) => {
    const siblings = children.get(parent);
    if (siblings === undefined) return;
    siblings.sort(compareSiblings);
    for (const todo of siblings) {
      const own = children.get(todo.id) ?? [];
      rows.push({
        todo,
        depth,
        childCount: own.length,
        todoChildCount: own.filter((child) => child.isTodo).length,
        completedChildCount: own.filter((child) => child.isTodo && child.completedAt !== null)
          .length,
      });
      if (!collapsed.has(todo.id)) visit(todo.id, depth + 1);
    }
  };
  visit(null, 0);
  return rows;
}
