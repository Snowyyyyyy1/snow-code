import {
  flattenTodoTree,
  OrchestratorMcpFailure,
  stripTodoInlineMentions,
  type Todo,
  type TodoError,
  TodoId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TodoService from "../../../todos/TodoService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MAX_LISTED_TODOS, type McpTodo, TodosToolkit } from "./tools.ts";

const toMcpTodo = (todo: Todo, depth: number): McpTodo => ({
  todoId: todo.id,
  parentId: todo.parentId,
  depth,
  text: stripTodoInlineMentions(todo.text),
  notes: todo.notes,
  projectId: todo.projectId,
  day: todo.day,
  isTodo: todo.isTodo,
  completedAt: todo.completedAt,
  threadId: todo.threadId,
});

const toFailure = (error: TodoError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "persistence" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

const make = Effect.gen(function* () {
  const todos = yield* TodoService.TodoService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;

  const callerThreadId = Effect.fn("TodosToolkit.callerThreadId")(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_credential_required",
        message: "Only an agent in a T3 thread has a thread to link.",
      });
    }
    return scope.thread.threadId;
  });

  const callerProjectId = Effect.fn("TodosToolkit.callerProjectId")(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread === undefined) return null;
    const shell = yield* threads
      .getThreadShell(scope.thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    return shell?.projectId ?? null;
  });

  // The server runs on the user's machine, so its zone is the user's day.
  const localToday = DateTime.nowInCurrentZone.pipe(
    Effect.provide(DateTime.layerCurrentZoneLocal),
    Effect.map(DateTime.formatIsoDate),
  );

  return {
    list_todos: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const view = input.view ?? "open";
        const threadId = input.thisThread === true ? yield* callerThreadId() : undefined;
        const today = yield* localToday;
        const all = yield* todos.list.pipe(Effect.mapError(toFailure));
        const open = (todo: Todo) => todo.isTodo && todo.completedAt === null;
        const kept = all.filter(
          (todo) =>
            (input.projectId === undefined || todo.projectId === input.projectId) &&
            (threadId === undefined || todo.threadId === threadId) &&
            (view === "all" ||
              (view === "open"
                ? open(todo)
                : todo.day === today || (todo.day < today && open(todo)))),
        );
        const rows = flattenTodoTree(kept);
        return {
          todos: rows.slice(0, MAX_LISTED_TODOS).map((row) => toMcpTodo(row.todo, row.depth)),
          truncated: rows.length > MAX_LISTED_TODOS,
        };
      }),
    ),
    save_todo: McpToolAccess.writes(
      ({ todoId, linkThisThread, ...fields }) =>
        Effect.gen(function* () {
          const threadId = linkThisThread === true ? yield* callerThreadId() : undefined;
          if (todoId === undefined && (fields.text === undefined || fields.text.trim() === "")) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A new to-do needs `text`.",
            });
          }
          const id = todoId ?? TodoId.make(yield* random.uuidV4());
          const projectId =
            fields.projectId !== undefined || todoId !== undefined
              ? fields.projectId
              : yield* callerProjectId();
          const given = Object.fromEntries(
            Object.entries(fields).filter(([, value]) => value !== undefined),
          ) as { [K in keyof typeof fields]?: Exclude<(typeof fields)[K], undefined> };
          const saved = yield* todos
            .upsert(
              {
                id,
                ...given,
                ...(projectId === undefined ? {} : { projectId }),
                ...(todoId === undefined && given.day === undefined
                  ? { day: yield* localToday }
                  : {}),
                ...(todoId === undefined && given.isTodo === undefined ? { isTodo: true } : {}),
                ...(threadId === undefined ? {} : { threadId }),
              },
              { existingOnly: todoId !== undefined },
            )
            .pipe(Effect.mapError(toFailure));
          const depth = flattenTodoTree(yield* todos.list.pipe(Effect.mapError(toFailure))).find(
            (row) => row.todo.id === saved.id,
          )?.depth;
          return { todo: toMcpTodo(saved, depth ?? 0) };
        }),
      { what: "change this environment's to-dos" },
    ),
    complete_todo: McpToolAccess.writes(
      ({ todoId, completed }) =>
        todos.upsert({ id: todoId, completed: completed ?? true }, { existingOnly: true }).pipe(
          Effect.map((saved) => ({ todo: toMcpTodo(saved, 0) })),
          Effect.mapError(toFailure),
        ),
      { what: "change this environment's to-dos" },
    ),
  } satisfies McpToolAccess.Handlers<typeof TodosToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(TodosToolkit, make);
