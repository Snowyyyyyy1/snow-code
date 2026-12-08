import {
  extractInlineTodoMentionIds,
  syncTodoMentionThreadIds,
  Todo,
  TodoError,
  type TodoDeleteInput,
  type TodoDeleteResult,
  type TodoId,
  type TodoRestoreInput,
  type TodoRestoreResult,
  type TodosUpdate,
  type TodoUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

/** How long `restore` can undo a delete, which bounds the outline's undo history. Older deleted rows are purged on the next delete. */
const TODO_RESTORE_WINDOW = Duration.hours(1);

export type TodoThreadChange = "settled" | "unsettled" | "deleted";

interface TodoRow {
  readonly todo_id: string;
  readonly parent_id: string | null;
  readonly order_key: string;
  readonly text: string;
  readonly notes: string | null;
  readonly project_id: string | null;
  readonly day: string;
  readonly is_todo: number;
  readonly remind_at: string | null;
  readonly reminder_fired_at: string | null;
  readonly completed_at: string | null;
  readonly completed_by: string | null;
  readonly thread_id: string | null;
  /** A JSON array of thread ids, decoded before it reaches a `Todo`. */
  readonly mention_thread_ids: string;
  readonly auto_complete: number;
  readonly created_at: string;
  readonly updated_at: string;
}

const decodeTodo = Schema.decodeUnknownEffect(Todo);
const mentionThreadIdsJson = Schema.fromJsonString(Schema.Array(ThreadId));
const decodeMentionThreadIds = Schema.decodeUnknownEffect(mentionThreadIdsJson);
const encodeMentionThreadIds = Schema.encodeSync(mentionThreadIdsJson);
const rowToTodo = (row: TodoRow) =>
  decodeMentionThreadIds(row.mention_thread_ids).pipe(
    Effect.flatMap((mentionThreadIds) =>
      decodeTodo({
        id: row.todo_id,
        parentId: row.parent_id,
        orderKey: row.order_key,
        text: row.text,
        notes: row.notes,
        projectId: row.project_id,
        day: row.day,
        isTodo: row.is_todo === 1,
        remindAt: row.remind_at,
        reminderFiredAt: row.reminder_fired_at,
        completedAt: row.completed_at,
        completedBy: row.completed_by,
        threadId: row.thread_id,
        mentionThreadIds,
        autoComplete: row.auto_complete === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }),
    ),
  );

export class TodoService extends Context.Service<
  TodoService,
  {
    readonly list: Effect.Effect<ReadonlyArray<Todo>, TodoError>;
    /** The whole list, then each change as it is written. */
    readonly subscribe: Stream.Stream<TodosUpdate, TodoError>;
    /** `existingOnly` fails with `not-found` instead of creating a to-do for an unknown id. */
    readonly upsert: (
      input: TodoUpsertInput,
      options?: { readonly existingOnly?: boolean },
    ) => Effect.Effect<Todo, TodoError>;
    readonly delete: (input: TodoDeleteInput) => Effect.Effect<TodoDeleteResult, TodoError>;
    readonly restore: (input: TodoRestoreInput) => Effect.Effect<TodoRestoreResult, TodoError>;
    /**
     * Follows a linked thread: settling completes to-dos that auto-complete, unsettling reopens
     * only what settling completed, and deleting the thread unlinks it. Returns the changed to-dos.
     */
    /** Marks reminders that are due as fired, once each, and returns their to-dos. */
    readonly fireDueReminders: Effect.Effect<ReadonlyArray<Todo>, TodoError>;
    readonly followThread: (
      change: TodoThreadChange,
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<Todo>, TodoError>;
  }
>()("t3/todos/TodoService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The fork may not add numbered migrations: upstream adds them daily and the numbers collide.
  // The `snow_` prefix keeps clear of a `todos` table upstream may add later.
  yield* sql`
    CREATE TABLE IF NOT EXISTS snow_todos (
      todo_id TEXT PRIMARY KEY,
      parent_id TEXT,
      order_key TEXT NOT NULL,
      text TEXT NOT NULL,
      notes TEXT,
      project_id TEXT,
      day TEXT NOT NULL,
      is_todo INTEGER NOT NULL DEFAULT 1,
      remind_at TEXT,
      reminder_fired_at TEXT,
      completed_at TEXT,
      completed_by TEXT,
      thread_id TEXT,
      mention_thread_ids TEXT NOT NULL DEFAULT '[]',
      auto_complete INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    )
  `;
  // Lists made before day pages had a due date instead: each line moves to its top-level
  // ancestor's due date, or the day that ancestor was written.
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(snow_todos)`;
  if (!columns.some((column) => column.name === "day")) {
    yield* sql.withTransaction(
      Effect.all([
        sql`ALTER TABLE snow_todos ADD COLUMN day TEXT`,
        sql`ALTER TABLE snow_todos ADD COLUMN is_todo INTEGER NOT NULL DEFAULT 1`,
        sql`
          WITH RECURSIVE tree(id, day) AS (
            SELECT todo_id, COALESCE(due_on, substr(created_at, 1, 10))
            FROM snow_todos WHERE parent_id IS NULL
            UNION
            SELECT snow_todos.todo_id, tree.day
            FROM snow_todos JOIN tree ON snow_todos.parent_id = tree.id
          )
          UPDATE snow_todos SET day = (SELECT day FROM tree WHERE tree.id = snow_todos.todo_id)
        `,
        sql`UPDATE snow_todos SET day = substr(created_at, 1, 10) WHERE day IS NULL`,
      ]),
    );
  }
  // Lists made before mentions existed have no column; new lines start with none.
  if (!columns.some((column) => column.name === "mention_thread_ids")) {
    yield* sql`ALTER TABLE snow_todos ADD COLUMN mention_thread_ids TEXT NOT NULL DEFAULT '[]'`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_snow_todos_parent
    ON snow_todos(parent_id, order_key)
    WHERE deleted_at IS NULL
  `;

  // Each reminder sweep reads only what is still due.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_snow_todos_due_reminders
    ON snow_todos(remind_at)
    WHERE reminder_fired_at IS NULL AND completed_at IS NULL AND deleted_at IS NULL
  `;

  // Upserts read, check, then write; one writer at a time keeps the checks true.
  const writeLock = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<TodosUpdate>();
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const toPersistenceError = <A, R>(
    effect: Effect.Effect<A, TodoError | SqlError.SqlError | Schema.SchemaError, R>,
  ) =>
    effect.pipe(
      Effect.catchTags({
        SqlError: (cause) => Effect.fail(new TodoError({ reason: "persistence", cause })),
        SchemaError: (cause) => Effect.fail(new TodoError({ reason: "persistence", cause })),
      }),
    );

  const findRow = (id: TodoId) =>
    sql<TodoRow & { readonly deleted_at: string | null }>`
      SELECT * FROM snow_todos WHERE todo_id = ${id}
    `.pipe(Effect.map((rows) => rows[0]));

  // Top-level lines are siblings only of the other top-level lines on their day.
  const lastSiblingKey = (parentId: TodoId | null, day: string) =>
    (parentId === null
      ? sql<{ readonly order_key: string | null }>`
          SELECT MAX(order_key) AS order_key FROM snow_todos
          WHERE parent_id IS NULL AND day = ${day} AND deleted_at IS NULL
        `
      : sql<{ readonly order_key: string | null }>`
          SELECT MAX(order_key) AS order_key FROM snow_todos
          WHERE parent_id = ${parentId} AND deleted_at IS NULL
        `
    ).pipe(Effect.map((rows) => rows[0]?.order_key ?? null));

  // UNION, not UNION ALL, so a cycle already in the table cannot loop forever.
  const isAncestorOrSelf = (candidate: TodoId, of: TodoId) =>
    sql<{ readonly found: number }>`
      WITH RECURSIVE chain(id) AS (
        SELECT ${of}
        UNION
        SELECT parent_id FROM snow_todos JOIN chain ON snow_todos.todo_id = chain.id
        WHERE parent_id IS NOT NULL
      )
      SELECT 1 AS found FROM chain WHERE id = ${candidate} LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  const aliveSubtree = (id: TodoId) =>
    sql<{ readonly todo_id: TodoId }>`
      WITH RECURSIVE subtree(id) AS (
        SELECT todo_id FROM snow_todos WHERE todo_id = ${id} AND deleted_at IS NULL
        UNION
        SELECT todo_id FROM snow_todos JOIN subtree ON snow_todos.parent_id = subtree.id
        WHERE deleted_at IS NULL
      )
      SELECT id AS todo_id FROM subtree
    `.pipe(Effect.map((rows) => rows.map((row) => row.todo_id)));

  const list: TodoService["Service"]["list"] = sql<TodoRow>`
    SELECT * FROM snow_todos WHERE deleted_at IS NULL ORDER BY order_key, todo_id
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.flatMap((rows) => Effect.forEach(rows, rowToTodo)),
    toPersistenceError,
    Effect.withSpan("TodoService.list"),
  );

  const subscribe: TodoService["Service"]["subscribe"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading, so a change written meanwhile is sent after the list.
      // Changes are whole rows by id, so one already in the list applies again harmlessly.
      const subscription = yield* PubSub.subscribe(changes);
      const todos = yield* list;
      return Stream.concat(
        Stream.succeed<TodosUpdate>({ _tag: "snapshot", todos }),
        Stream.fromSubscription(subscription),
      );
    }),
  );

  const upsert = Effect.fn("TodoService.upsert")(
    function* (input: TodoUpsertInput, options?: { readonly existingOnly?: boolean }) {
      const now = yield* nowIso;
      const existing = yield* findRow(input.id);
      if (existing !== undefined && existing.deleted_at !== null) {
        return yield* new TodoError({ reason: "already-exists", todoId: input.id });
      }
      if (existing === undefined && options?.existingOnly === true) {
        return yield* new TodoError({ reason: "not-found", todoId: input.id });
      }
      const current = existing === undefined ? undefined : yield* rowToTodo(existing);

      const parentId = input.parentId === undefined ? (current?.parentId ?? null) : input.parentId;
      const parent = parentId === null ? undefined : yield* findRow(parentId);
      if (parentId !== null && (parent === undefined || parent.deleted_at !== null)) {
        return yield* new TodoError({ reason: "parent-not-found", todoId: input.id });
      }
      if (
        parentId !== null &&
        current !== undefined &&
        parentId !== current.parentId &&
        (yield* isAncestorOrSelf(input.id, parentId))
      ) {
        return yield* new TodoError({ reason: "cycle", todoId: input.id });
      }
      const day = parent?.day ?? input.day ?? current?.day;
      if (day === undefined) {
        return yield* new TodoError({ reason: "day-required", todoId: input.id });
      }
      const moved =
        current === undefined ||
        parentId !== current.parentId ||
        (parentId === null && day !== current.day);
      let orderKey = input.orderKey ?? current?.orderKey;
      if (input.orderKey === undefined && moved) {
        orderKey = pinOrderKeyBetween(yield* lastSiblingKey(parentId, day), null) ?? undefined;
      }
      if (orderKey === undefined) {
        return yield* new TodoError({ reason: "order-key-exhausted", todoId: input.id });
      }

      const isTodo = input.isTodo ?? current?.isTodo ?? false;
      const wasCompleted = current !== undefined && current.completedAt !== null;
      const completion = !(isTodo && (input.completed ?? wasCompleted))
        ? { completedAt: null, completedBy: null }
        : wasCompleted
          ? { completedAt: current.completedAt, completedBy: current.completedBy }
          : { completedAt: now, completedBy: "user" as const };
      // One ISO form for every stored time, so the reminder sweep can compare them as text.
      let remindAt = current?.remindAt ?? null;
      if (input.remindAt !== undefined && input.remindAt !== null) {
        const parsed = DateTime.make(input.remindAt);
        if (Option.isNone(parsed)) {
          return yield* new TodoError({ reason: "invalid-remind-at", todoId: input.id });
        }
        remindAt = DateTime.formatIso(parsed.value);
      } else if (input.remindAt === null) {
        remindAt = null;
      }
      const nextText = input.text ?? current?.text ?? "";
      const nextMentionThreadIds =
        input.mentionThreadIds !== undefined
          ? [...new Set([...extractInlineTodoMentionIds(nextText), ...input.mentionThreadIds])]
          : input.text !== undefined
            ? syncTodoMentionThreadIds(
                nextText,
                current?.text ?? "",
                current?.mentionThreadIds ?? [],
              )
            : (current?.mentionThreadIds ?? []);
      const next: Todo = {
        id: input.id,
        parentId,
        orderKey,
        text: nextText,
        notes: input.notes === undefined ? (current?.notes ?? null) : input.notes,
        projectId: input.projectId === undefined ? (current?.projectId ?? null) : input.projectId,
        day,
        isTodo,
        remindAt,
        reminderFiredAt:
          remindAt === (current?.remindAt ?? null) ? (current?.reminderFiredAt ?? null) : null,
        ...completion,
        threadId: input.threadId === undefined ? (current?.threadId ?? null) : input.threadId,
        mentionThreadIds: nextMentionThreadIds,
        autoComplete: input.autoComplete ?? current?.autoComplete ?? true,
        createdAt: current?.createdAt ?? now,
        updatedAt: now,
      };
      yield* sql`
        INSERT INTO snow_todos (
          todo_id, parent_id, order_key, text, notes, project_id, day, is_todo, remind_at,
          reminder_fired_at, completed_at, completed_by, thread_id, mention_thread_ids,
          auto_complete, created_at, updated_at
        ) VALUES (
          ${next.id}, ${next.parentId}, ${next.orderKey}, ${next.text}, ${next.notes},
          ${next.projectId}, ${next.day}, ${next.isTodo ? 1 : 0}, ${next.remindAt},
          ${next.reminderFiredAt},
          ${next.completedAt}, ${next.completedBy}, ${next.threadId},
          ${encodeMentionThreadIds(next.mentionThreadIds)},
          ${next.autoComplete ? 1 : 0}, ${next.createdAt}, ${next.updatedAt}
        )
        ON CONFLICT (todo_id) DO UPDATE SET
          parent_id = excluded.parent_id,
          order_key = excluded.order_key,
          text = excluded.text,
          notes = excluded.notes,
          project_id = excluded.project_id,
          day = excluded.day,
          is_todo = excluded.is_todo,
          remind_at = excluded.remind_at,
          reminder_fired_at = excluded.reminder_fired_at,
          completed_at = excluded.completed_at,
          completed_by = excluded.completed_by,
          thread_id = excluded.thread_id,
          mention_thread_ids = excluded.mention_thread_ids,
          auto_complete = excluded.auto_complete,
          updated_at = excluded.updated_at
      `;
      // Everything under a line is on that line's day.
      const descendants =
        current === undefined || current.day === day
          ? []
          : yield* sql<TodoRow>`
              WITH RECURSIVE subtree(id) AS (
                SELECT todo_id FROM snow_todos WHERE parent_id = ${next.id}
                UNION
                SELECT todo_id FROM snow_todos JOIN subtree ON snow_todos.parent_id = subtree.id
              )
              UPDATE snow_todos SET day = ${day}, updated_at = ${now}
              WHERE todo_id IN (SELECT id FROM subtree) AND deleted_at IS NULL
              RETURNING *
            `.pipe(Effect.flatMap((rows) => Effect.forEach(rows, rowToTodo)));
      yield* PubSub.publish(changes, {
        _tag: "changed",
        todos: [next, ...descendants],
        removed: [],
      });
      return next;
    },
    toPersistenceError,
    writeLock.withPermits(1),
  );

  const remove = Effect.fn("TodoService.delete")(
    function* (input: TodoDeleteInput) {
      const now = yield* DateTime.now;
      const ids = yield* aliveSubtree(input.id);
      if (ids.length === 0) return yield* new TodoError({ reason: "not-found", todoId: input.id });
      const purgeBefore = DateTime.formatIso(DateTime.subtractDuration(now, TODO_RESTORE_WINDOW));
      yield* sql.withTransaction(
        Effect.all([
          sql`DELETE FROM snow_todos WHERE deleted_at IS NOT NULL AND deleted_at < ${purgeBefore}`,
          sql`
            UPDATE snow_todos SET deleted_at = ${DateTime.formatIso(now)}
            WHERE todo_id IN ${sql.in(ids)}
          `,
        ]),
      );
      yield* PubSub.publish(changes, { _tag: "changed", todos: [], removed: ids });
      return { deletedIds: ids };
    },
    toPersistenceError,
    writeLock.withPermits(1),
  );

  const restore = Effect.fn("TodoService.restore")(
    function* (input: TodoRestoreInput) {
      if (input.ids.length === 0) return { restoredIds: [] };
      const now = yield* nowIso;
      const rows = yield* sql.withTransaction(
        Effect.gen(function* () {
          const deleted = yield* sql<{ readonly todo_id: TodoId }>`
            SELECT todo_id FROM snow_todos
            WHERE todo_id IN ${sql.in(input.ids)} AND deleted_at IS NOT NULL
          `;
          const ids = deleted.map((row) => row.todo_id);
          if (ids.length === 0) return [];
          yield* sql`
            UPDATE snow_todos SET deleted_at = NULL, updated_at = ${now}
            WHERE todo_id IN ${sql.in(ids)}
          `;
          // A parent deleted separately, or purged, stays gone; its restored children move up.
          yield* sql`
            UPDATE snow_todos SET parent_id = NULL
            WHERE todo_id IN ${sql.in(ids)}
              AND parent_id IS NOT NULL
              AND parent_id NOT IN (SELECT todo_id FROM snow_todos WHERE deleted_at IS NULL)
          `;
          return yield* sql<TodoRow>`SELECT * FROM snow_todos WHERE todo_id IN ${sql.in(ids)}`;
        }),
      );
      const todos = yield* Effect.forEach(rows, rowToTodo);
      if (todos.length > 0) {
        yield* PubSub.publish(changes, { _tag: "changed", todos, removed: [] });
      }
      return { restoredIds: todos.map((todo) => todo.id) };
    },
    toPersistenceError,
    writeLock.withPermits(1),
  );

  const fireDueReminders: TodoService["Service"]["fireDueReminders"] = Effect.gen(function* () {
    const now = yield* nowIso;
    const rows = yield* sql<TodoRow>`
      UPDATE snow_todos SET reminder_fired_at = ${now}, updated_at = ${now}
      WHERE remind_at <= ${now}
        AND reminder_fired_at IS NULL AND completed_at IS NULL AND deleted_at IS NULL
      RETURNING *
    `;
    const todos = yield* Effect.forEach(rows, rowToTodo);
    if (todos.length > 0) {
      yield* PubSub.publish(changes, { _tag: "changed", todos, removed: [] });
    }
    return todos;
  }).pipe(
    toPersistenceError,
    writeLock.withPermits(1),
    Effect.withSpan("TodoService.fireDueReminders"),
  );

  // A deleted thread leaves its links and its mentions; the to-dos stay as they are otherwise.
  const unlinkDeletedThread = Effect.fn("TodoService.unlinkDeletedThread")(function* (
    threadId: ThreadId,
    now: string,
  ) {
    const linked = yield* sql<TodoRow & { readonly deleted_at: string | null }>`
        UPDATE snow_todos SET thread_id = NULL, updated_at = ${now}
        WHERE thread_id = ${threadId}
        RETURNING *
      `;
    const mentioning = yield* sql<TodoRow & { readonly deleted_at: string | null }>`
        UPDATE snow_todos
        SET mention_thread_ids = (
          SELECT json_group_array(value) FROM json_each(snow_todos.mention_thread_ids)
          WHERE value <> ${threadId}
        ), updated_at = ${now}
        WHERE EXISTS (
          SELECT 1 FROM json_each(snow_todos.mention_thread_ids) WHERE value = ${threadId}
        )
        RETURNING *
      `;
    const alive = new Map(
      [...linked, ...mentioning]
        .filter((row) => row.deleted_at === null)
        .map((row) => [row.todo_id, row] as const),
    );
    return [...alive.values()];
  });

  const followThread = Effect.fn("TodoService.followThread")(
    function* (change: TodoThreadChange, threadId: ThreadId) {
      const now = yield* nowIso;
      const rows =
        change === "settled"
          ? yield* sql<TodoRow>`
              UPDATE snow_todos
              SET completed_at = ${now}, completed_by = 'thread', updated_at = ${now}
              WHERE thread_id = ${threadId} AND deleted_at IS NULL
                AND auto_complete = 1 AND is_todo = 1 AND completed_at IS NULL
              RETURNING *
            `
          : change === "unsettled"
            ? yield* sql<TodoRow>`
                UPDATE snow_todos
                SET completed_at = NULL, completed_by = NULL, updated_at = ${now}
                WHERE thread_id = ${threadId} AND deleted_at IS NULL AND completed_by = 'thread'
                RETURNING *
              `
            : yield* unlinkDeletedThread(threadId, now);
      const todos = yield* Effect.forEach(rows, rowToTodo);
      if (todos.length > 0) {
        yield* PubSub.publish(changes, { _tag: "changed", todos, removed: [] });
      }
      return todos;
    },
    toPersistenceError,
    writeLock.withPermits(1),
  );

  return TodoService.of({
    list,
    subscribe,
    upsert,
    delete: remove,
    restore,
    fireDueReminders,
    followThread,
  });
});

export const layer = Layer.effect(TodoService, make);
