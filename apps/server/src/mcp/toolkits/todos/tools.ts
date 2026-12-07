import {
  IsoDate,
  TODO_NOTES_MAX_LENGTH,
  TODO_TEXT_MAX_LENGTH,
  IsoDateTime,
  OrchestratorMcpFailure,
  ProjectId,
  ThreadId,
  TodoId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TodoService from "../../../todos/TodoService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// `McpToolAccess.writes` checks the caller's thread is live through ThreadManagementService.
const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  TodoService.TodoService,
];

/** Most to-dos `list_todos` returns at once, so one call cannot fill an agent's context. */
export const MAX_LISTED_TODOS = 200;

export const McpTodo = Schema.Struct({
  todoId: TodoId,
  parentId: Schema.NullOr(TodoId),
  /** 0 for a top-level to-do; children follow their parent in the list. */
  depth: Schema.Number,
  text: Schema.String,
  notes: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(ProjectId),
  /** The day page the line is on. */
  day: IsoDate,
  /** false for a plain note line, which has no checkbox. */
  isTodo: Schema.Boolean,
  completedAt: Schema.NullOr(IsoDateTime),
  threadId: Schema.NullOr(ThreadId),
});
export type McpTodo = typeof McpTodo.Type;

const ListTodosInput = Schema.Struct({
  view: Schema.optional(
    Schema.Literals(["open", "today", "all"]).annotate({
      description:
        "open (default): to-dos not done. today: everything on today's page, plus to-dos not done from earlier days. all: everything.",
    }),
  ),
  projectId: Schema.optional(ProjectId.annotate({ description: "Only this project's to-dos." })),
  thisThread: Schema.optional(
    Schema.Boolean.annotate({ description: "Only to-dos linked to this thread." }),
  ),
});

const ListTodosResult = Schema.Struct({
  todos: Schema.Array(McpTodo),
  truncated: Schema.Boolean,
});

const ListTodosTool = Tool.make("list_todos", {
  description:
    "List the user's to-dos in outline order: each to-do before its children. Use it for what is left to do today, or to find a `todoId` for `save_todo` and `complete_todo`.",
  parameters: ListTodosInput,
  success: ListTodosResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List to-dos")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SaveTodoInput = Schema.Struct({
  todoId: Schema.optional(
    TodoId.annotate({ description: "Omit to create. Pass to change only the fields given." }),
  ),
  text: Schema.optional(
    Schema.String.check(Schema.isMaxLength(TODO_TEXT_MAX_LENGTH)).annotate({
      description: "One line. Required when creating.",
    }),
  ),
  notes: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(TODO_NOTES_MAX_LENGTH))),
  ),
  parentId: Schema.optional(
    Schema.NullOr(TodoId).annotate({
      description: "Nest under this to-do, after its children. null moves it to the top level.",
    }),
  ),
  projectId: Schema.optional(
    Schema.NullOr(ProjectId).annotate({
      description: "A new to-do defaults to this thread's project.",
    }),
  ),
  day: Schema.optional(
    IsoDate.annotate({
      description:
        "The day page to put a top-level line on, as YYYY-MM-DD. A new line defaults to today.",
    }),
  ),
  isTodo: Schema.optional(
    Schema.Boolean.annotate({
      description: "false writes a plain note line with no checkbox. Defaults to true.",
    }),
  ),
  linkThisThread: Schema.optional(
    Schema.Boolean.annotate({
      description: "Link the to-do to this thread, so the to-do list shows the thread's status.",
    }),
  ),
});

const TodoResult = Schema.Struct({ todo: McpTodo });

const SaveTodoTool = Tool.make("save_todo", {
  description:
    "Add a to-do to the user's persistent to-do list in Snow Code, or change one. When the user asks you to write down, track, or check off to-dos, you must call this tool for each to-do before doing the work; a checklist in your answer or your own plan tool (`update_plan`, TodoWrite) does not put anything on the user's list. Do not use `schedule_task`, which starts agent runs.",
  parameters: SaveTodoInput,
  success: TodoResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Save a to-do")
  .annotate(Tool.Destructive, false);

const CompleteTodoInput = Schema.Struct({
  todoId: TodoId,
  completed: Schema.optional(
    Schema.Boolean.annotate({ description: "false reopens it. Defaults to true." }),
  ),
});

const CompleteTodoTool = Tool.make("complete_todo", {
  description:
    "Check off a to-do when its work is done, or reopen it. Completing a to-do leaves its children as they are.",
  parameters: CompleteTodoInput,
  success: TodoResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Complete a to-do")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const TodosToolkit = Toolkit.make(ListTodosTool, SaveTodoTool, CompleteTodoTool);
