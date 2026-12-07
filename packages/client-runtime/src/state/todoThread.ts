import {
  flattenTodoTree,
  stripTodoInlineMentions,
  type ThreadId,
  type Todo,
  type TodoId,
} from "@t3tools/contracts";

import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { effectiveSnoozed, type ThreadSnoozeShell } from "./threadSettled.ts";

/** What a to-do's linked thread is doing, as its chip shows it. */
export type TodoThreadState = "snoozed" | "needs-you" | "working" | "done" | "unread" | "idle";

export type TodoThreadShell = Parameters<typeof isThreadWorking>[0] &
  ThreadSnoozeShell &
  Pick<EnvironmentThreadShell, "settledOverride" | "lastVisitedAt">;

export function todoThreadState(
  shell: TodoThreadShell,
  options: { readonly now: string },
): TodoThreadState {
  // A snooze keeps a question the user already saw for later, so it outranks the question.
  if (effectiveSnoozed(shell, options)) return "snoozed";
  if (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    shell.pendingSubagentRequest != null
  ) {
    return "needs-you";
  }
  if (isThreadWorking(shell)) return "working";
  if (shell.settledOverride === "settled") return "done";
  const run = shell.latestRun;
  if (
    run?.completedAt != null &&
    run.status !== "interrupted" &&
    run.status !== "cancelled" &&
    (shell.lastVisitedAt == null || Date.parse(run.completedAt) > Date.parse(shell.lastVisitedAt))
  ) {
    return "unread";
  }
  return "idle";
}

/**
 * The prompt a to-do becomes: its ancestors as a breadcrumb when asked, its text and notes,
 * then its subtree as a Markdown checklist. Plain structure, so it reads the same in any language.
 */
export function renderTodoPrompt(
  todos: ReadonlyArray<Todo>,
  id: TodoId,
  options: {
    readonly includeAncestors: boolean;
    readonly resolveMentionTitle?: (threadId: ThreadId) => string | null;
  },
): string {
  const textOf = (todo: Todo) => stripTodoInlineMentions(todo.text, options.resolveMentionTitle);
  const byId = new Map(todos.map((todo) => [todo.id, todo]));
  const root = byId.get(id);
  if (root === undefined) return "";

  const ancestors: Todo[] = [];
  for (
    let parent = root.parentId === null ? undefined : byId.get(root.parentId);
    parent !== undefined && parent !== root && !ancestors.includes(parent);
    parent = parent.parentId === null ? undefined : byId.get(parent.parentId)
  ) {
    ancestors.unshift(parent);
  }

  const inSubtree = new Set<TodoId>([id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const todo of todos) {
      if (todo.parentId !== null && inSubtree.has(todo.parentId) && !inSubtree.has(todo.id)) {
        inSubtree.add(todo.id);
        grew = true;
      }
    }
  }
  const checklist = flattenTodoTree(todos.filter((todo) => inSubtree.has(todo.id)))
    .filter((row) => row.todo.id !== id)
    .map(
      (row) =>
        `${"  ".repeat(row.depth - 1)}- [${row.todo.completedAt === null ? " " : "x"}] ${textOf(row.todo)}`,
    );

  return [
    options.includeAncestors && ancestors.length > 0
      ? ancestors.map((todo) => textOf(todo)).join(" › ")
      : null,
    textOf(root),
    root.notes?.trim() || null,
    checklist.length > 0 ? checklist.join("\n") : null,
  ]
    .filter((part) => part !== null && part !== "")
    .join("\n\n");
}
