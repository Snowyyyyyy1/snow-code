import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { encodeInlineTodoMention, ThreadId, TodoId, type TodosUpdate } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as TodoReminders from "./TodoReminders.ts";
import * as TodoService from "./TodoService.ts";

const layerAt = (filename: string) =>
  TodoService.layer.pipe(Layer.provide(NodeSqliteClient.layer({ filename })));
const layerMemory = layerAt(":memory:");

const a = TodoId.make("a");
const b = TodoId.make("b");
const c = TodoId.make("c");
const d = TodoId.make("d");
const day = "2026-12-04";

const failureReason = <A, E extends { readonly reason: string }>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error.reason
    : undefined;

/** a > b > c, and d at the top level after a. */
const seedTree = Effect.gen(function* () {
  const todos = yield* TodoService.TodoService;
  yield* todos.upsert({ id: a, day, text: "plan the trip", isTodo: true });
  yield* todos.upsert({ id: b, parentId: a, text: "book flights", isTodo: true });
  yield* todos.upsert({ id: c, parentId: b, text: "compare prices", isTodo: true });
  yield* todos.upsert({ id: d, day, text: "pack", isTodo: true });
  return todos;
});

it.effect("creates nested to-dos, places new siblings last, and patches only given fields", () =>
  Effect.gen(function* () {
    const todos = yield* seedTree;
    const patched = yield* todos.upsert({ id: a, text: "plan the holiday" });
    const list = yield* todos.list;
    const byId = new Map(list.map((todo) => [todo.id, todo]));

    assert.deepStrictEqual(
      list.map((todo) => [todo.id, todo.parentId]),
      [
        [a, null],
        [b, a],
        [c, b],
        [d, null],
      ],
    );
    assert.isTrue(byId.get(a)!.orderKey < byId.get(d)!.orderKey);
    assert.strictEqual(patched.text, "plan the holiday");
    assert.strictEqual(patched.day, day);
    assert.strictEqual(patched.parentId, null);
    assert.strictEqual(patched.orderKey, byId.get(a)!.orderKey);
    assert.isTrue(patched.autoComplete);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("refuses to move a to-do under itself or its descendants", () =>
  Effect.gen(function* () {
    const todos = yield* seedTree;
    assert.strictEqual(
      failureReason(yield* Effect.exit(todos.upsert({ id: a, parentId: c }))),
      "cycle",
    );
    assert.strictEqual(
      failureReason(yield* Effect.exit(todos.upsert({ id: a, parentId: a }))),
      "cycle",
    );
    assert.strictEqual(
      failureReason(yield* Effect.exit(todos.upsert({ id: a, parentId: TodoId.make("missing") }))),
      "parent-not-found",
    );

    const moved = yield* todos.upsert({ id: c, parentId: d });
    assert.strictEqual(moved.parentId, d);
    const toTop = yield* todos.upsert({ id: b, parentId: null });
    assert.strictEqual(toTop.parentId, null);
    const list = yield* todos.list;
    assert.isTrue(
      list.find((todo) => todo.id === d)!.orderKey < list.find((todo) => todo.id === b)!.orderKey,
    );
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("puts a new top-level line on a day and a child on its parent's day", () =>
  Effect.gen(function* () {
    const todos = yield* seedTree;
    assert.strictEqual(
      failureReason(yield* Effect.exit(todos.upsert({ id: TodoId.make("e"), text: "no day" }))),
      "day-required",
    );
    const child = yield* todos.upsert({
      id: TodoId.make("e"),
      parentId: a,
      day: "2030-01-01",
      text: "child",
    });
    assert.strictEqual(child.day, day);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("moves a line with everything under it to another day, last on that day", () =>
  Effect.gen(function* () {
    const todos = yield* seedTree;
    const tomorrow = "2026-12-05";
    yield* todos.upsert({ id: TodoId.make("x"), day: tomorrow, text: "already there" });
    const moved = yield* todos.upsert({ id: a, day: tomorrow });
    const byId = new Map((yield* todos.list).map((todo) => [todo.id, todo]));
    assert.deepStrictEqual(
      [a, b, c, d].map((id) => byId.get(id)!.day),
      [tomorrow, tomorrow, tomorrow, day],
    );
    assert.isTrue(byId.get(TodoId.make("x"))!.orderKey < moved.orderKey);

    const outdented = yield* todos.upsert({ id: c, parentId: null });
    assert.strictEqual(outdented.day, tomorrow);
    const indented = yield* todos.upsert({ id: c, parentId: d });
    assert.strictEqual(indented.day, day);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("creates a plain note unless the caller explicitly asks for a to-do", () =>
  Effect.gen(function* () {
    const todos = yield* TodoService.TodoService;
    const plain = yield* todos.upsert({ id: a, day, text: "plain note" });
    const task = yield* todos.upsert({ id: b, day, text: "explicit task", isTodo: true });
    assert.isFalse(plain.isTodo);
    assert.strictEqual(plain.completedAt, null);
    assert.isTrue(task.isTodo);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("never completes a plain line, and turning a done to-do into text reopens it", () =>
  Effect.gen(function* () {
    const todos = yield* seedTree;
    const note = yield* todos.upsert({ id: d, isTodo: false, completed: true });
    assert.isFalse(note.isTodo);
    assert.strictEqual(note.completedAt, null);
    yield* todos.upsert({ id: b, completed: true });
    const text = yield* todos.upsert({ id: b, isTodo: false });
    assert.strictEqual(text.completedAt, null);
    const back = yield* todos.upsert({ id: b, isTodo: true });
    assert.strictEqual(back.completedAt, null);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("puts each line of a list from before day pages on its top-level due date", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-todos-" });
    const filename = `${dir}/state.sqlite`;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE snow_todos (
          todo_id TEXT PRIMARY KEY, parent_id TEXT, order_key TEXT NOT NULL, text TEXT NOT NULL,
          notes TEXT, project_id TEXT, due_on TEXT, remind_at TEXT, reminder_fired_at TEXT,
          completed_at TEXT, completed_by TEXT, thread_id TEXT, auto_complete INTEGER NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
        )
      `;
      const created = "2026-11-30T09:00:00.000Z";
      yield* sql`
        INSERT INTO snow_todos
          (todo_id, parent_id, order_key, text, due_on, auto_complete, created_at, updated_at)
        VALUES
          ('dated', NULL, 'n', 'dated', '2026-12-24', 1, ${created}, ${created}),
          ('under', 'dated', 'n', 'under', NULL, 1, ${created}, ${created}),
          ('undated', NULL, 'u', 'undated', NULL, 1, ${created}, ${created})
      `;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
    const list = yield* TodoService.TodoService.pipe(
      Effect.flatMap((todos) => todos.list),
      Effect.provide(layerAt(filename)),
    );
    assert.deepStrictEqual(
      list.map((todo) => [todo.id, todo.day, todo.isTodo]),
      [
        ["dated", "2026-12-24", true],
        ["under", "2026-12-24", true],
        ["undated", "2026-11-30", true],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("records completion once and clears it when reopened", () =>
  Effect.gen(function* () {
    const todos = yield* seedTree;
    const done = yield* todos.upsert({ id: b, completed: true });
    assert.strictEqual(done.completedBy, "user");
    assert.isNotNull(done.completedAt);
    const again = yield* todos.upsert({ id: b, completed: true, text: "book cheap flights" });
    assert.strictEqual(again.completedAt, done.completedAt);
    const reopened = yield* todos.upsert({ id: b, completed: false });
    assert.strictEqual(reopened.completedAt, null);
    assert.strictEqual(reopened.completedBy, null);
    const parent = (yield* todos.list).find((todo) => todo.id === a)!;
    assert.strictEqual(parent.completedAt, null);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("deletes a to-do with its subtree and restores it in place", () =>
  Effect.gen(function* () {
    const todos = yield* seedTree;
    const before = yield* todos.list;
    const { deletedIds } = yield* todos.delete({ id: a });
    assert.sameMembers([...deletedIds], [a, b, c]);
    assert.deepStrictEqual(
      (yield* todos.list).map((todo) => todo.id),
      [d],
    );
    assert.strictEqual(
      failureReason(yield* Effect.exit(todos.upsert({ id: b, text: "edited elsewhere" }))),
      "already-exists",
    );
    assert.strictEqual(failureReason(yield* Effect.exit(todos.delete({ id: a }))), "not-found");

    const { restoredIds } = yield* todos.restore({ ids: deletedIds });
    assert.sameMembers([...restoredIds], [a, b, c]);
    const after = yield* todos.list;
    assert.deepStrictEqual(
      after.map((todo) => [todo.id, todo.parentId, todo.orderKey, todo.text]),
      before.map((todo) => [todo.id, todo.parentId, todo.orderKey, todo.text]),
    );
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("restores a child whose parent was deleted separately at the top level", () =>
  Effect.gen(function* () {
    const todos = yield* seedTree;
    const child = yield* todos.delete({ id: c });
    yield* todos.delete({ id: b });
    yield* todos.restore({ ids: child.deletedIds });
    const restored = (yield* todos.list).find((todo) => todo.id === c);
    assert.strictEqual(restored?.parentId, null);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("keeps to-dos when the server restarts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-todos-" });
    const layer = layerAt(`${dir}/state.sqlite`);
    const written = yield* seedTree.pipe(
      Effect.flatMap((todos) => todos.list),
      Effect.provide(layer),
    );
    const reread = yield* TodoService.TodoService.pipe(
      Effect.flatMap((todos) => todos.list),
      Effect.provide(layer),
    );
    assert.deepStrictEqual(reread, written);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps each line's mentions through a restart and drops a deleted thread's", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-todos-" });
    const layer = layerAt(`${dir}/state.sqlite`);
    const first = ThreadId.make("thread-first");
    const second = ThreadId.make("thread-second");
    yield* Effect.gen(function* () {
      const todos = yield* TodoService.TodoService;
      yield* todos.upsert({ id: a, day, text: "research" });
      yield* todos.upsert({ id: b, parentId: a, text: "compare", mentionThreadIds: [first] });
      yield* todos.upsert({ id: c, parentId: a, text: "tidy", mentionThreadIds: [first] });
      yield* todos.upsert({
        id: d,
        day,
        text: "write up",
        mentionThreadIds: [first, second, first],
      });
      yield* todos.upsert({ id: c, mentionThreadIds: [second] });
    }).pipe(Effect.provide(layer));

    const reread = yield* TodoService.TodoService.pipe(
      Effect.flatMap((todos) => todos.list),
      Effect.provide(layer),
    );
    const byId = new Map(reread.map((todo) => [todo.id, todo]));
    assert.deepStrictEqual(byId.get(a)?.mentionThreadIds, []);
    assert.deepStrictEqual(byId.get(b)?.mentionThreadIds, [first]);
    assert.deepStrictEqual(byId.get(c)?.mentionThreadIds, [second]);
    assert.deepStrictEqual(byId.get(d)?.mentionThreadIds, [first, second]);
    assert.strictEqual(byId.get(d)?.threadId, null);

    const changed = yield* TodoService.TodoService.pipe(
      Effect.flatMap((todos) => todos.followThread("deleted", first)),
      Effect.provide(layer),
    );
    assert.deepStrictEqual(
      changed.map((todo) => [todo.id, todo.mentionThreadIds]),
      [
        [b, []],
        [d, [second]],
      ],
    );
    const after = new Map(
      (yield* TodoService.TodoService.pipe(
        Effect.flatMap((todos) => todos.list),
        Effect.provide(layer),
      )).map((todo) => [todo.id, todo.mentionThreadIds]),
    );
    assert.deepStrictEqual(after.get(c), [second]);
    assert.deepStrictEqual(after.get(d), [second]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("syncs inline mention tokens into mentionThreadIds while keeping legacy mentions", () =>
  Effect.gen(function* () {
    const todos = yield* TodoService.TodoService;
    const inlineId = ThreadId.make("thread-inline");
    const legacyId = ThreadId.make("thread-legacy");
    const item = TodoId.make("inline-sync");

    const created = yield* todos.upsert({
      id: item,
      text: `Check ${encodeInlineTodoMention(inlineId)}`,
      day,
      mentionThreadIds: [legacyId],
    });
    assert.deepStrictEqual(created.mentionThreadIds, [inlineId, legacyId]);

    const trimmed = yield* todos.upsert({
      id: item,
      text: "Check plain",
    });
    assert.deepStrictEqual(trimmed.mentionThreadIds, [legacyId]);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("gives a list written before mentions an empty mention list", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-todos-" });
    const filename = `${dir}/state.sqlite`;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE snow_todos (
          todo_id TEXT PRIMARY KEY, parent_id TEXT, order_key TEXT NOT NULL, text TEXT NOT NULL,
          notes TEXT, project_id TEXT, day TEXT NOT NULL, is_todo INTEGER NOT NULL DEFAULT 1,
          remind_at TEXT, reminder_fired_at TEXT, completed_at TEXT, completed_by TEXT,
          thread_id TEXT, auto_complete INTEGER NOT NULL, created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL, deleted_at TEXT
        )
      `;
      yield* sql`
        INSERT INTO snow_todos (todo_id, order_key, text, day, auto_complete, created_at, updated_at)
        VALUES ('old', 'b', 'old line', ${day}, 1, '2026-12-04T09:00:00.000Z', '2026-12-04T09:00:00.000Z')
      `;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
    const list = yield* TodoService.TodoService.pipe(
      Effect.flatMap((todos) => todos.list),
      Effect.provide(layerAt(filename)),
    );
    assert.deepStrictEqual(
      list.map((todo) => [todo.id, todo.mentionThreadIds]),
      [[TodoId.make("old"), []]],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("sends the list first, then each change", () =>
  Effect.gen(function* () {
    const todos = yield* seedTree;
    const listed = yield* Deferred.make<void>();
    const frames = yield* todos.subscribe.pipe(
      Stream.tap((update) =>
        update._tag === "snapshot" ? Deferred.succeed(listed, undefined) : Effect.void,
      ),
      Stream.take(4),
      Stream.runCollect,
      Effect.forkScoped,
    );
    yield* Deferred.await(listed);
    const edited = yield* todos.upsert({ id: d, text: "pack light" });
    const { deletedIds } = yield* todos.delete({ id: b });
    yield* todos.restore({ ids: deletedIds });

    const [snapshot, edit, removal, restore] = (yield* Fiber.join(frames)) as Array<TodosUpdate>;
    assert.strictEqual(snapshot!._tag, "snapshot");
    assert.lengthOf(snapshot!._tag === "snapshot" ? snapshot!.todos : [], 4);
    assert.deepStrictEqual(edit, { _tag: "changed", todos: [edited], removed: [] });
    assert.deepStrictEqual(removal, { _tag: "changed", todos: [], removed: deletedIds });
    assert.sameMembers(restore!._tag === "changed" ? restore!.todos.map((todo) => todo.id) : [], [
      b,
      c,
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerMemory)),
);

it.effect(
  "follows a linked thread: settle completes, unsettle reopens only its own, delete unlinks",
  () =>
    Effect.gen(function* () {
      const todos = yield* TodoService.TodoService;
      const thread = ThreadId.make("thread-1");
      const other = ThreadId.make("thread-2");
      yield* todos.upsert({ id: a, day, text: "auto", threadId: thread, isTodo: true });
      yield* todos.upsert({
        id: b,
        day,
        text: "manual",
        threadId: thread,
        autoComplete: false,
        isTodo: true,
      });
      yield* todos.upsert({
        id: c,
        day,
        text: "checked by hand",
        threadId: thread,
        completed: true,
        isTodo: true,
      });
      yield* todos.upsert({ id: d, day, text: "another thread", threadId: other, isTodo: true });
      const state = () =>
        todos.list.pipe(
          Effect.map((list) =>
            list.map((todo) => [todo.id, todo.completedBy, todo.threadId] as const),
          ),
        );

      const cases: ReadonlyArray<{
        readonly change: TodoService.TodoThreadChange;
        readonly changed: ReadonlyArray<TodoId>;
        readonly expected: ReadonlyArray<readonly [TodoId, string | null, ThreadId | null]>;
      }> = [
        {
          change: "settled",
          changed: [a],
          expected: [
            [a, "thread", thread],
            [b, null, thread],
            [c, "user", thread],
            [d, null, other],
          ],
        },
        {
          change: "settled",
          changed: [],
          expected: [
            [a, "thread", thread],
            [b, null, thread],
            [c, "user", thread],
            [d, null, other],
          ],
        },
        {
          change: "unsettled",
          changed: [a],
          expected: [
            [a, null, thread],
            [b, null, thread],
            [c, "user", thread],
            [d, null, other],
          ],
        },
        {
          change: "deleted",
          changed: [a, b, c],
          expected: [
            [a, null, null],
            [b, null, null],
            [c, "user", null],
            [d, null, other],
          ],
        },
      ];
      for (const { change, changed, expected } of cases) {
        const result = yield* todos.followThread(change, thread);
        assert.deepStrictEqual(
          result.map((todo) => todo.id).toSorted(),
          [...changed].toSorted(),
          change,
        );
        assert.deepStrictEqual(yield* state(), expected, change);
      }
    }).pipe(Effect.provide(layerMemory)),
);

it.effect("leaves a deleted to-do alone when its thread settles", () =>
  Effect.gen(function* () {
    const todos = yield* TodoService.TodoService;
    const thread = ThreadId.make("thread-1");
    yield* todos.upsert({ id: a, day, text: "gone", threadId: thread });
    yield* todos.delete({ id: a });
    assert.deepStrictEqual(yield* todos.followThread("settled", thread), []);
    assert.deepStrictEqual(yield* todos.followThread("deleted", thread), []);
    yield* todos.restore({ ids: [a] });
    const [restored] = yield* todos.list;
    assert.strictEqual(restored?.completedAt, null);
    assert.strictEqual(restored?.threadId, null);
  }).pipe(Effect.provide(layerMemory)),
);

const layerWithSql = TodoService.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.effect("fires a due reminder once, again after a new time, and never for done to-dos", () =>
  Effect.gen(function* () {
    const todos = yield* TodoService.TodoService;
    const inMinutes = (minutes: number) =>
      DateTime.now.pipe(Effect.map((now) => DateTime.formatIso(DateTime.add(now, { minutes }))));
    yield* todos.upsert({
      id: a,
      day,
      text: "call back",
      remindAt: yield* inMinutes(1),
      isTodo: true,
    });
    yield* todos.upsert({
      id: b,
      day,
      text: "done already",
      remindAt: yield* inMinutes(1),
      completed: true,
      isTodo: true,
    });
    const fired = () =>
      todos.list.pipe(
        Effect.map((list) => list.map((todo) => [todo.id, todo.reminderFiredAt !== null])),
      );

    yield* TodoReminders.layer.pipe(Layer.build);
    yield* TestClock.adjust("30 seconds");
    assert.deepStrictEqual(yield* fired(), [
      [a, false],
      [b, false],
    ]);

    yield* TestClock.adjust("35 seconds");
    assert.deepStrictEqual(yield* fired(), [
      [a, true],
      [b, false],
    ]);
    const firstMark = (yield* todos.list)[0]?.reminderFiredAt;

    yield* TestClock.adjust("1 minute");
    assert.strictEqual((yield* todos.list)[0]?.reminderFiredAt, firstMark);
    assert.deepStrictEqual(yield* todos.fireDueReminders, []);

    yield* todos.upsert({ id: a, remindAt: yield* inMinutes(2) });
    assert.deepStrictEqual(yield* fired(), [
      [a, false],
      [b, false],
    ]);
    yield* TestClock.adjust("2 minutes");
    assert.deepStrictEqual(yield* fired(), [
      [a, true],
      [b, false],
    ]);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerMemory, Scheduler.layer))),
);

it.effect("keeps a fired reminder fired when the server restarts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const filename = `${dir}/todos.sqlite`;
    const firstRun = yield* Effect.gen(function* () {
      const todos = yield* TodoService.TodoService;
      // The test clock starts at the epoch, so this time is already due.
      yield* todos.upsert({ id: a, day, text: "standup", remindAt: "1969-12-31T23:00:00Z" });
      return yield* todos.fireDueReminders;
    }).pipe(Effect.provide(layerAt(filename)));
    assert.deepStrictEqual(
      firstRun.map((todo) => todo.id),
      [a],
    );
    assert.strictEqual(firstRun[0]?.remindAt, "1969-12-31T23:00:00.000Z");

    const secondRun = yield* TodoService.TodoService.pipe(
      Effect.flatMap((todos) => todos.fireDueReminders),
      Effect.provide(layerAt(filename)),
    );
    assert.deepStrictEqual(secondRun, []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses a reminder time that is not a date and time", () =>
  Effect.gen(function* () {
    const todos = yield* TodoService.TodoService;
    assert.strictEqual(
      failureReason(yield* Effect.exit(todos.upsert({ id: a, day, text: "x", remindAt: "soon" }))),
      "invalid-remind-at",
    );
  }).pipe(Effect.provide(layerMemory)),
);

it.effect("finds due reminders through the partial index, not a table scan", () =>
  Effect.gen(function* () {
    yield* TodoService.TodoService;
    const sql = yield* SqlClient.SqlClient;
    // Mirrors the sweep in TodoService.fireDueReminders.
    const plan = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN
      UPDATE snow_todos SET reminder_fired_at = ${"now"}
      WHERE remind_at <= ${"now"}
        AND reminder_fired_at IS NULL AND completed_at IS NULL AND deleted_at IS NULL
      RETURNING *
    `;
    const details = plan.map((row) => row.detail).join("\n");
    assert.include(details, "idx_snow_todos_due_reminders");
    assert.notMatch(details, /SCAN snow_todos(?! USING)/);
  }).pipe(Effect.provide(layerWithSql)),
);
