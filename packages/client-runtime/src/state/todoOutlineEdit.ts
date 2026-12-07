/**
 * Outline edits that span several lines: undo history, multi-line paste, Markdown copy, the
 * breadcrumb of a zoomed line, and commands run on a block selection. Pure, like todoOutline.
 */
import type { ScopedTodo } from "./todos.ts";
import {
  type EnvironmentId,
  extractInlineTodoMentionIds,
  type IsoDate,
  stripTodoInlineMentions,
  syncTodoMentionThreadIds,
  type ThreadId,
  type Todo,
  type TodoId,
  type TodoUpsertInput,
} from "@t3tools/contracts";
import { pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";

import {
  applyPending,
  type OutlineChange,
  type OutlineContext,
  type OutlinePlan,
  type OutlineRow,
  type OutlineZoom,
  pendingFor,
  type PendingTodo,
  planOutlineCommand,
  realSiblings,
  todoKey,
  withOrderKey,
} from "./todoOutline.ts";

const findTodo = (todos: ReadonlyArray<ScopedTodo>, environmentId: EnvironmentId, id: TodoId) =>
  todos.find((scoped) => scoped.environmentId === environmentId && scoped.todo.id === id)?.todo;

function subtree(
  todos: ReadonlyArray<ScopedTodo>,
  environmentId: EnvironmentId,
  rootId: TodoId,
): ReadonlyArray<Todo> {
  const own = todos.filter((scoped) => scoped.environmentId === environmentId).map((s) => s.todo);
  const ids = new Set<TodoId>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const todo of own) {
      if (!ids.has(todo.id) && todo.parentId !== null && ids.has(todo.parentId)) {
        ids.add(todo.id);
        grew = true;
      }
    }
  }
  return own.filter((todo) => ids.has(todo.id));
}

function previousFields(todo: Todo, input: TodoUpsertInput): TodoUpsertInput {
  const moved =
    input.parentId !== undefined || input.orderKey !== undefined || input.day !== undefined;
  return {
    id: todo.id,
    ...(moved
      ? {
          parentId: todo.parentId,
          ...withOrderKey(todo.orderKey === "" ? null : todo.orderKey),
          ...(todo.parentId === null ? { day: todo.day } : {}),
        }
      : {}),
    ...(input.text === undefined ? {} : { text: todo.text }),
    ...(input.notes === undefined ? {} : { notes: todo.notes }),
    ...(input.projectId === undefined ? {} : { projectId: todo.projectId }),
    ...(input.remindAt === undefined ? {} : { remindAt: todo.remindAt }),
    ...(input.threadId === undefined ? {} : { threadId: todo.threadId }),
    ...(input.mentionThreadIds === undefined ? {} : { mentionThreadIds: todo.mentionThreadIds }),
    ...(input.autoComplete === undefined ? {} : { autoComplete: todo.autoComplete }),
    ...(input.isTodo === undefined && input.completed === undefined
      ? {}
      : {
          isTodo: todo.isTodo,
          ...(todo.isTodo ? { completed: todo.completedAt !== null } : {}),
        }),
  };
}

/**
 * The changes that put the outline back as `shown` has it, for changes about to be sent. Run in
 * reverse order of the originals, so a line created then edited is first un-edited, then deleted.
 */
export function invertChanges(
  changes: ReadonlyArray<OutlineChange>,
  shown: ReadonlyArray<ScopedTodo>,
): ReadonlyArray<OutlineChange> {
  const inverse: OutlineChange[] = [];
  for (const change of changes) {
    const { environmentId } = change;
    if (change.restore !== undefined) {
      const ids = new Set(change.restore.map((todo) => todo.id));
      for (const todo of change.restore) {
        if (todo.parentId === null || !ids.has(todo.parentId)) {
          inverse.push({ environmentId, deleteId: todo.id });
        }
      }
      continue;
    }
    if (change.deleteId !== undefined) {
      const removed = subtree(shown, environmentId, change.deleteId);
      if (removed.length > 0) inverse.push({ environmentId, restore: removed });
      continue;
    }
    const input = change.upsert;
    if (input === undefined) continue;
    const current = findTodo(shown, environmentId, input.id);
    inverse.push(
      current === undefined
        ? { environmentId, deleteId: input.id }
        : { environmentId, upsert: previousFields(current, input) },
    );
  }
  return inverse.reverse();
}

/** Steps to undo and redo, newest last. Each step is the changes that reverse one edit. */
export interface OutlineHistory {
  readonly undo: ReadonlyArray<ReadonlyArray<OutlineChange>>;
  readonly redo: ReadonlyArray<ReadonlyArray<OutlineChange>>;
}

export const EMPTY_OUTLINE_HISTORY: OutlineHistory = { undo: [], redo: [] };
const HISTORY_LIMIT = 100;

/** Why changes are sent: a new edit clears redo; undo and redo record their own reversal. */
export type OutlineHistoryMode = "edit" | "undo" | "redo";

export function recordOutlineStep(
  history: OutlineHistory,
  mode: OutlineHistoryMode,
  inverse: ReadonlyArray<OutlineChange>,
): OutlineHistory {
  if (inverse.length === 0) return history;
  if (mode === "undo") return { ...history, redo: [...history.redo, inverse] };
  const undo = [...history.undo, inverse].slice(-HISTORY_LIMIT);
  return mode === "redo" ? { ...history, undo } : { undo, redo: [] };
}

/** The step to send for undo or redo, and the history without it. */
export function takeOutlineStep(
  history: OutlineHistory,
  mode: "undo" | "redo",
): { readonly step: ReadonlyArray<OutlineChange>; readonly history: OutlineHistory } | null {
  const stack = history[mode];
  const step = stack.at(-1);
  if (step === undefined) return null;
  return { step, history: { ...history, [mode]: stack.slice(0, -1) } };
}

export interface PastedLine {
  readonly depth: number;
  readonly text: string;
  readonly isTodo: boolean;
  readonly completed: boolean;
}

const BULLET = /^(?:[-*+]|\d+[.)])\s+/;
const CHECKBOX = /^\[([ xX])\]\s*/;

/**
 * Plain text pasted as outline lines: one line each, indentation sets the nesting, list bullets
 * drop, and `[ ]` / `[x]` make to-dos. Null for a single line, which the field pastes itself.
 */
export function parsePastedLines(text: string): ReadonlyArray<PastedLine> | null {
  const raw = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (raw.length < 2) return null;
  const widths: number[] = [];
  return raw.map((line) => {
    const indent = line.match(/^[\t ]*/)![0].replaceAll("\t", "    ").length;
    while (widths.length > 0 && widths.at(-1)! > indent) widths.pop();
    if (widths.length === 0 || widths.at(-1)! < indent) widths.push(indent);
    let body = line.trim().replace(BULLET, "");
    const box = body.match(CHECKBOX);
    if (box !== null) body = body.slice(box[0].length);
    return {
      depth: widths.length - 1,
      text: body,
      isTodo: box !== null,
      completed: box !== null && box[1] !== " ",
    };
  });
}

/**
 * Pasting several lines into a row: the first joins the row at the caret, the rest follow it with
 * their nesting kept relative to the first, and the text after the caret ends the last line.
 */
export function planPaste(
  rowKey: string,
  context: OutlineContext,
  lines: ReadonlyArray<PastedLine>,
): OutlinePlan | null {
  const row = context.rows.find((candidate) => candidate.key === rowKey);
  const [first, ...rest] = lines;
  if (row === undefined || first === undefined) return null;
  const { environmentId, todo } = row;
  const before = context.text.slice(0, context.caret);
  const after = context.text.slice(context.caret);
  const changes: OutlineChange[] = [];
  const takesFirstState = before.trim() === "" && first.isTodo;
  const firstText = before + first.text + (rest.length === 0 ? after : "");
  const firstMentions = syncTodoMentionThreadIds(firstText, todo.text, todo.mentionThreadIds);
  const firstMentionsChanged =
    firstMentions.length !== todo.mentionThreadIds.length ||
    firstMentions.some((id, idx) => id !== todo.mentionThreadIds[idx]);
  changes.push({
    environmentId,
    upsert: {
      id: todo.id,
      text: firstText,
      ...(firstMentionsChanged ? { mentionThreadIds: firstMentions } : {}),
      ...(takesFirstState ? { isTodo: true, completed: first.completed } : {}),
    },
  });

  const siblings = realSiblings(context.todos, environmentId, todo.parentId, context.day);
  const nextSibling = siblings[siblings.findIndex((sibling) => sibling.id === todo.id) + 1];
  const ownChildren = realSiblings(context.todos, environmentId, todo.id, context.day);
  // The last line at each relative depth, with the order key the next one there goes after.
  const parents: Array<{ id: TodoId; lastKey: string | null }> = [
    { id: todo.id, lastKey: ownChildren.at(-1)?.orderKey ?? null },
  ];
  let siblingKey: string | null = todo.orderKey;
  let last: { id: TodoId; text: string } | null = null;
  let previousDepth = 0;
  for (const [at, line] of rest.entries()) {
    const depth = Math.max(0, Math.min(line.depth - first.depth, previousDepth + 1));
    previousDepth = depth;
    const id = context.newId();
    let parentId: TodoId | null;
    let orderKey: string | null;
    if (depth === 0) {
      parentId = todo.parentId;
      orderKey = pinOrderKeyBetween(siblingKey, nextSibling?.orderKey ?? null);
      siblingKey = orderKey;
    } else {
      const parent = parents[depth - 1]!;
      parentId = parent.id;
      orderKey = pinOrderKeyBetween(parent.lastKey, null);
      parent.lastKey = orderKey;
    }
    parents.length = depth + 1;
    parents[depth] = { id, lastKey: null };
    const isLast = at === rest.length - 1;
    const text = line.text + (isLast ? after : "");
    const lineMentions = extractInlineTodoMentionIds(text);
    changes.push({
      environmentId,
      upsert: {
        id,
        parentId,
        ...withOrderKey(orderKey),
        text,
        ...(lineMentions.length > 0 ? { mentionThreadIds: lineMentions } : {}),
        projectId: todo.projectId,
        day: context.day,
        isTodo: line.isTodo,
        ...(line.completed ? { completed: true } : {}),
      },
    });
    last = { id, text: line.text };
  }
  return {
    changes,
    focus:
      last === null
        ? { key: row.key, caret: before.length + first.text.length }
        : { key: todoKey(environmentId, last.id), caret: last.text.length },
  };
}

function markdownLine(
  todo: Todo,
  depth: number,
  resolveMentionTitle?: (threadId: ThreadId) => string | null,
): string {
  const box = todo.isTodo ? (todo.completedAt === null ? "[ ] " : "[x] ") : "";
  const text = stripTodoInlineMentions(todo.text, resolveMentionTitle);
  return `${"  ".repeat(depth)}- ${box}${text}`;
}

/** The lines under `roots`, children included even when folded, as a Markdown list. */
export function outlineMarkdown(
  todos: ReadonlyArray<ScopedTodo>,
  roots: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly todo: Todo }>,
  options?: { readonly resolveMentionTitle?: (threadId: ThreadId) => string | null },
): string {
  const lines: string[] = [];
  const visit = (environmentId: EnvironmentId, todo: Todo, depth: number) => {
    lines.push(markdownLine(todo, depth, options?.resolveMentionTitle));
    for (const child of realSiblings(todos, environmentId, todo.id, todo.day)) {
      visit(environmentId, child, depth + 1);
    }
  };
  for (const root of roots) visit(root.environmentId, root.todo, 0);
  return lines.join("\n");
}

/** The zoomed line and the lines above it, top-level first. Empty when the line is gone. */
export function outlineAncestors(
  todos: ReadonlyArray<ScopedTodo>,
  zoom: OutlineZoom,
): ReadonlyArray<Todo> {
  const chain: Todo[] = [];
  const seen = new Set<TodoId>();
  let current = findTodo(todos, zoom.environmentId, zoom.id);
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift(current);
    current =
      current.parentId === null ? undefined : findTodo(todos, zoom.environmentId, current.parentId);
  }
  return chain;
}

export type OutlineBatchCommand =
  | "cycleTodo"
  | "indent"
  | "outdent"
  | "moveUp"
  | "moveDown"
  | "delete";

/** Selected rows whose parent is not also selected: a command on a parent carries its children. */
export function topSelectedRows(
  rows: ReadonlyArray<OutlineRow>,
  keys: ReadonlySet<string>,
): ReadonlyArray<OutlineRow> {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const hasSelectedAncestor = (row: OutlineRow) => {
    let parentId = row.todo.parentId;
    while (parentId !== null) {
      const key = todoKey(row.environmentId, parentId);
      if (keys.has(key)) return true;
      parentId = byKey.get(key)?.todo.parentId ?? null;
    }
    return false;
  };
  return rows.filter((row) => keys.has(row.key) && !hasSelectedAncestor(row));
}

/**
 * One command over a block selection. Lines go one at a time against the outline as the earlier
 * ones left it, so a run of siblings indents under the same parent and moves as one block.
 */
export function planBatch(
  command: OutlineBatchCommand,
  keys: ReadonlySet<string>,
  context: Omit<OutlineContext, "text" | "caret"> & {
    readonly now: string;
    readonly rebuild: (todos: ReadonlyArray<ScopedTodo>) => ReadonlyArray<OutlineRow>;
  },
): ReadonlyArray<OutlineChange> {
  const selected = topSelectedRows(context.rows, keys);
  if (command === "cycleTodo") {
    // One state for the whole block, the next one after the least advanced line's.
    const next = selected.some((row) => !row.todo.isTodo)
      ? "todo"
      : selected.some((row) => row.todo.completedAt === null)
        ? "done"
        : "note";
    return selected.map((row) => ({
      environmentId: row.environmentId,
      upsert:
        next === "todo"
          ? { id: row.todo.id, isTodo: true }
          : next === "done"
            ? { id: row.todo.id, completed: true }
            : { id: row.todo.id, isTodo: false },
    }));
  }
  if (command === "delete") {
    return selected.map((row) => ({ environmentId: row.environmentId, deleteId: row.todo.id }));
  }
  const order =
    command === "moveDown" || command === "outdent" ? [...selected].reverse() : selected;
  let todos = context.todos;
  let rows = context.rows;
  const changes: OutlineChange[] = [];
  for (const target of order) {
    const plan = planOutlineCommand(command, target.key, {
      ...context,
      rows,
      todos,
      text: target.todo.text,
      caret: target.todo.text.length,
    });
    // A block moves together or not at all: one line stuck at an edge stops the rest.
    if (plan.changes.length === 0 && (command === "moveUp" || command === "moveDown")) return [];
    changes.push(...plan.changes);
    const pending = new Map<string, PendingTodo>(
      plan.changes.flatMap((change) =>
        pendingFor(change, todos, context.now).map(
          ([key, todo]) => [key, { todo, settledAgainst: null }] as const,
        ),
      ),
    );
    todos = applyPending(todos, pending);
    rows = context.rebuild(todos);
  }
  return changes;
}

/** Moves a block of top-level lines to another day; children follow their line. */
export function planBatchMoveToDay(
  rows: ReadonlyArray<OutlineRow>,
  keys: ReadonlySet<string>,
  day: IsoDate,
): ReadonlyArray<OutlineChange> {
  return topSelectedRows(rows, keys).map((row) => ({
    environmentId: row.environmentId,
    upsert: { id: row.todo.id, parentId: null, day },
  }));
}
