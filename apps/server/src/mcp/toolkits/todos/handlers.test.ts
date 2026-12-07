import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  encodeInlineTodoMention,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TodoId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { Tool } from "effect/ai";

import * as TodoService from "../../../todos/TodoService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as TodosHandlers from "./handlers.ts";
import { TodosToolkit } from "./tools.ts";

const THREAD_ID = ThreadId.make("thread-1");

const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const setup = Effect.gen(function* () {
  const layerDependencies = Layer.mergeAll(
    TodoService.layer.pipe(Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    McpToolAccessTestkit.liveThreadsLayer,
    NodeCrypto.layer,
  );
  const context = yield* Layer.build(layerDependencies);
  const toolkit = yield* TodosToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(TodosHandlers.layer)),
    Effect.provide(context),
  );
  const call = <Name extends keyof typeof TodosToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.flatMap((chunk) => {
        const last = chunk.at(-1)!;
        if (last.isFailure) return Effect.fail(last.result);
        return Effect.succeed(last.result as Tool.Success<(typeof TodosToolkit.tools)[Name]>);
      }),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provide(context),
    );
  return { call };
});

describe("to-do toolkit handlers", () => {
  it.effect("lets an agent note steps as to-dos and check them off one by one", () =>
    Effect.gen(function* () {
      const { call } = yield* setup;
      const plan = yield* call("save_todo", { text: "Ship the release", linkThisThread: true });
      expect(plan.todo.projectId).toBe(ProjectId.make("project:mcp-test"));
      expect(plan.todo.threadId).toBe(THREAD_ID);
      for (const text of ["Bump the version", "Write notes", "Tag it"]) {
        yield* call("save_todo", { text, parentId: plan.todo.todoId, linkThisThread: true });
      }
      const listed = yield* call("list_todos", { thisThread: true });
      expect(listed.todos.map((todo) => [todo.text, todo.depth])).toEqual([
        ["Ship the release", 0],
        ["Bump the version", 1],
        ["Write notes", 1],
        ["Tag it", 1],
      ]);

      const first = listed.todos[1]!;
      const done = yield* call("complete_todo", { todoId: first.todoId });
      expect(done.todo.completedAt).not.toBeNull();
      const open = yield* call("list_todos", {});
      expect(open.todos.map((todo) => todo.text)).toEqual([
        "Ship the release",
        "Write notes",
        "Tag it",
      ]);
      const all = yield* call("list_todos", { view: "all" });
      expect(all.todos).toHaveLength(4);
      yield* call("complete_todo", { todoId: first.todoId, completed: false });
      expect((yield* call("list_todos", {})).todos).toHaveLength(4);
    }).pipe(Effect.scoped),
  );

  it.effect("lists today's page and earlier open to-dos in the today view", () =>
    Effect.gen(function* () {
      const { call } = yield* setup;
      yield* TestClock.setTime(Date.parse("2026-12-04T12:00:00.000Z"));
      const today = DateTime.formatIsoDate(
        yield* DateTime.nowInCurrentZone.pipe(Effect.provide(DateTime.layerCurrentZoneLocal)),
      );
      yield* call("save_todo", { text: "Left over", day: "2000-01-01" });
      const finished = yield* call("save_todo", { text: "Finished earlier", day: "2000-01-02" });
      yield* call("complete_todo", { todoId: finished.todo.todoId });
      yield* call("save_todo", { text: "Old note", day: "2000-01-03", isTodo: false });
      yield* call("save_todo", { text: "Someday", day: "2999-01-01" });
      const added = yield* call("save_todo", { text: "Written today" });
      expect(added.todo.day).toBe(today);
      const listed = yield* call("list_todos", { view: "today" });
      expect(listed.todos.map((todo) => todo.text).sort()).toEqual(["Left over", "Written today"]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to create a to-do from an unknown id or without text", () =>
    Effect.gen(function* () {
      const { call } = yield* setup;
      const unknown = TodoId.make("missing");
      for (const exit of [
        yield* Effect.exit(call("complete_todo", { todoId: unknown })),
        yield* Effect.exit(call("save_todo", { todoId: unknown, text: "edited" })),
        yield* Effect.exit(call("save_todo", { notes: "no text" })),
      ]) {
        expect(Exit.isFailure(exit)).toBe(true);
      }
      expect((yield* call("list_todos", { view: "all" })).todos).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("strips inline mention tokens from MCP list_todos text output", () =>
    Effect.gen(function* () {
      const { call } = yield* setup;
      const mentioned = ThreadId.make("thread-mention");
      yield* call("save_todo", {
        text: `Review ${encodeInlineTodoMention(mentioned)} soon`,
        day: "2026-12-04",
      });
      const listed = yield* call("list_todos", { view: "all" });
      expect(listed.todos[0]?.text).toBe("Review soon");
    }).pipe(Effect.scoped),
  );
});
