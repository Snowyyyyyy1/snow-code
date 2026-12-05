import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId, TodoId, type TodosUpdate } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as TodoService from "./TodoService.ts";

const layerAt = (filename: string) =>
  TodoService.layer.pipe(Layer.provide(NodeSqliteClient.layer({ filename })));
const layerMemory = layerAt(":memory:");

const a = TodoId.make("a");
const b = TodoId.make("b");
const c = TodoId.make("c");
const d = TodoId.make("d");

const failureReason = <A, E extends { readonly reason: string }>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error.reason
    : undefined;

/** a > b > c, and d at the top level after a. */
const seedTree = Effect.gen(function* () {
  const todos = yield* TodoService.TodoService;
  yield* todos.upsert({ id: a, text: "plan the trip" });
  yield* todos.upsert({ id: b, parentId: a, text: "book flights" });
  yield* todos.upsert({ id: c, parentId: b, text: "compare prices" });
  yield* todos.upsert({ id: d, text: "pack" });
  return todos;
});

it.effect("creates nested to-dos, places new siblings last, and patches only given fields", () =>
  Effect.gen(function* () {
    const todos = yield* seedTree;
    const patched = yield* todos.upsert({ id: a, text: "plan the holiday", dueOn: "2026-12-24" });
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
    assert.strictEqual(patched.dueOn, "2026-12-24");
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
      yield* todos.upsert({ id: a, text: "auto", threadId: thread });
      yield* todos.upsert({ id: b, text: "manual", threadId: thread, autoComplete: false });
      yield* todos.upsert({ id: c, text: "checked by hand", threadId: thread, completed: true });
      yield* todos.upsert({ id: d, text: "another thread", threadId: other });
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
    yield* todos.upsert({ id: a, text: "gone", threadId: thread });
    yield* todos.delete({ id: a });
    assert.deepStrictEqual(yield* todos.followThread("settled", thread), []);
    assert.deepStrictEqual(yield* todos.followThread("deleted", thread), []);
    yield* todos.restore({ ids: [a] });
    const [restored] = yield* todos.list;
    assert.strictEqual(restored?.completedAt, null);
    assert.strictEqual(restored?.threadId, null);
  }).pipe(Effect.provide(layerMemory)),
);
