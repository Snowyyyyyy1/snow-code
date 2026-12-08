import type { ScopedTodo } from "./todos.ts";
import {
  type EnvironmentId,
  extractInlineTodoMentionIds,
  flattenTodoTree,
  type IsoDate,
  type ProjectId,
  syncTodoMentionThreadIds,
  type ThreadId,
  type Todo,
  type TodoId,
  type TodoUpsertInput,
} from "@t3tools/contracts";
import { pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";
export const todoKey = (environmentId: EnvironmentId, id: TodoId) => `${environmentId}|${id}`;
const keyOf = (scoped: ScopedTodo) => todoKey(scoped.environmentId, scoped.todo.id);

export interface TodoProjectFilter {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export interface OutlineRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly todo: Todo;
  readonly depth: number;
  /** The day of this row's top-level ancestor in the page stream. */
  readonly day: IsoDate;
  /** Children in the whole list, so a parent's progress does not change with the view. */
  readonly childCount: number;
  readonly todoChildCount: number;
  readonly completedChildCount: number;
  /** Children this view shows when the row is expanded; the row folds only when it has some. */
  readonly visibleChildCount: number;
  readonly collapsed: boolean;
}

/**
 * The day of a line's top-level ancestor. The server keeps a subtree on one day, but a move
 * still waiting for the server has changed only the line that moved.
 */
function rootDays(todos: ReadonlyArray<Todo>): ReadonlyMap<TodoId, IsoDate> {
  const byId = new Map(todos.map((todo) => [todo.id, todo]));
  const days = new Map<TodoId, IsoDate>();
  const dayOf = (todo: Todo, seen: Set<TodoId>): IsoDate => {
    const known = days.get(todo.id);
    if (known !== undefined) return known;
    const parent = todo.parentId === null ? undefined : byId.get(todo.parentId);
    seen.add(todo.id);
    const day = parent === undefined || seen.has(parent.id) ? todo.day : dayOf(parent, seen);
    days.set(todo.id, day);
    return day;
  };
  for (const todo of todos) dayOf(todo, new Set());
  return days;
}

function groupByEnvironment(
  todos: ReadonlyArray<ScopedTodo>,
): ReadonlyMap<EnvironmentId, ReadonlyArray<Todo>> {
  const byEnvironment = new Map<EnvironmentId, Todo[]>();
  for (const { environmentId, todo } of todos) {
    const list = byEnvironment.get(environmentId);
    if (list === undefined) byEnvironment.set(environmentId, [todo]);
    else list.push(todo);
  }
  return byEnvironment;
}

/** A line shown as its own page: the outline lists only what is under it. */
export interface OutlineZoom {
  readonly environmentId: EnvironmentId;
  readonly id: TodoId;
}

function descendantIds(todos: ReadonlyArray<Todo>, rootId: TodoId): ReadonlySet<TodoId> {
  const found = new Set<TodoId>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const todo of todos) {
      if (found.has(todo.id) || todo.parentId === null) continue;
      if (todo.parentId === rootId || found.has(todo.parentId)) {
        found.add(todo.id);
        grew = true;
      }
    }
  }
  return found;
}

/** The rows of one day page, environment by environment in the order given. */
export function buildOutline(
  todos: ReadonlyArray<ScopedTodo>,
  options: {
    readonly day: IsoDate;
    readonly project: TodoProjectFilter | null;
    readonly collapsed: ReadonlySet<string>;
    readonly zoom?: OutlineZoom | null;
  },
): ReadonlyArray<OutlineRow> {
  const rows: OutlineRow[] = [];
  const zoom = options.zoom ?? null;
  for (const [environmentId, all] of groupByEnvironment(todos)) {
    const { project } = options;
    if (project !== null && project.environmentId !== environmentId) continue;
    if (zoom !== null && zoom.environmentId !== environmentId) continue;
    const counts = new Map(flattenTodoTree(all).map((row) => [row.todo.id, row]));
    const days = rootDays(all);
    // Under a zoomed line its children are the top level, whatever the day or project filter.
    const zoomed = zoom === null ? null : descendantIds(all, zoom.id);
    const shown = all.filter((todo) =>
      zoomed !== null
        ? zoomed.has(todo.id)
        : days.get(todo.id) === options.day &&
          (project === null || todo.projectId === project.projectId),
    );
    const visibleChildren = new Map(flattenTodoTree(shown).map((row) => [row.todo.id, row]));
    const collapsedIds = new Set(
      shown
        .filter((todo) => options.collapsed.has(todoKey(environmentId, todo.id)))
        .map((t) => t.id),
    );
    for (const row of flattenTodoTree(shown, collapsedIds)) {
      const full = counts.get(row.todo.id);
      rows.push({
        key: todoKey(environmentId, row.todo.id),
        environmentId,
        todo: row.todo,
        depth: row.depth,
        day: options.day,
        childCount: full?.childCount ?? 0,
        todoChildCount: full?.todoChildCount ?? 0,
        completedChildCount: full?.completedChildCount ?? 0,
        visibleChildCount: visibleChildren.get(row.todo.id)?.childCount ?? 0,
        collapsed: collapsedIds.has(row.todo.id),
      });
    }
  }
  return rows;
}

/** An open to-do on a day before `today`, shown at the top of today's page until it is moved. */
export interface LeftoverTodo {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly todo: Todo;
  readonly day: IsoDate;
}

/** Open to-dos from earlier days, latest day first, in outline order within a day. */
export function leftoverTodos(
  todos: ReadonlyArray<ScopedTodo>,
  options: { readonly today: IsoDate; readonly project: TodoProjectFilter | null },
): ReadonlyArray<LeftoverTodo> {
  const leftovers: LeftoverTodo[] = [];
  for (const [environmentId, all] of groupByEnvironment(todos)) {
    const { project } = options;
    if (project !== null && project.environmentId !== environmentId) continue;
    const days = rootDays(all);
    for (const { todo } of flattenTodoTree(all)) {
      const day = days.get(todo.id)!;
      if (
        day < options.today &&
        todo.isTodo &&
        todo.completedAt === null &&
        (project === null || todo.projectId === project.projectId)
      ) {
        leftovers.push({ key: todoKey(environmentId, todo.id), environmentId, todo, day });
      }
    }
  }
  // A stable sort keeps outline order within each day.
  return leftovers.sort((left, right) =>
    left.day < right.day ? 1 : left.day > right.day ? -1 : 0,
  );
}

/** Moves a line, and everything under it, to the end of another day's page. */
export function planMoveToDay(
  environmentId: EnvironmentId,
  todo: Todo,
  day: IsoDate,
): OutlineChange {
  return { environmentId, upsert: { id: todo.id, parentId: null, day } };
}

export type OutlineCommand =
  | "split"
  | "removeEmpty"
  | "mergeUp"
  | "mergeDown"
  | "cycleTodo"
  | "indent"
  | "outdent"
  | "moveUp"
  | "moveDown"
  | "collapse"
  | "expand"
  | "focusPrevious"
  | "focusNext"
  | "focusPreviousEnd"
  | "focusNextStart"
  | "delete";

export interface OutlineKey {
  readonly key: string;
  readonly mod: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
  /** The caret sits at the start of the text with nothing selected. */
  readonly caretAtStart: boolean;
  /** The caret sits at the end of the text with nothing selected. */
  readonly caretAtEnd?: boolean;
  readonly empty: boolean;
}

/** Keys the page handles itself rather than as an edit of the row. */
export type OutlineViewAction = "zoomIn" | "zoomOut" | "selectBlock";

/** The outline command a key press in a row's text field runs, or null to let the field have it. */
export function resolveOutlineKey(input: OutlineKey): OutlineCommand | OutlineViewAction | null {
  const { key, mod, shift, alt } = input;
  if (alt) {
    if (mod || shift) return null;
    // Only at the text's edge, so Option-arrow still moves the caret by word inside the text.
    if (key === "ArrowRight" && input.caretAtEnd === true) return "zoomIn";
    if (key === "ArrowLeft" && input.caretAtStart) return "zoomOut";
    return null;
  }
  if (key === "Escape" && !mod && !shift) return "selectBlock";
  if (key === "Delete" && !mod && !shift && input.caretAtEnd === true) return "mergeDown";
  if (key === "Enter") return mod ? (shift ? null : "cycleTodo") : shift ? null : "split";
  if (key === "Tab" && !mod) return shift ? "outdent" : "indent";
  if (key === "ArrowLeft" && !mod && !shift && input.caretAtStart) return "focusPreviousEnd";
  if (key === "ArrowRight" && !mod && !shift && input.caretAtEnd === true) return "focusNextStart";
  if (key === "ArrowUp")
    return mod ? (shift ? "moveUp" : "collapse") : shift ? null : "focusPrevious";
  if (key === "ArrowDown")
    return mod ? (shift ? "moveDown" : "expand") : shift ? null : "focusNext";
  if (key === "Backspace") {
    if (mod && shift) return "delete";
    if (!mod && !shift && input.caretAtStart) return input.empty ? "removeEmpty" : "mergeUp";
  }
  return null;
}

export interface OutlineChange {
  readonly environmentId: EnvironmentId;
  readonly upsert?: TodoUpsertInput;
  readonly deleteId?: TodoId;
  /** Deleted to-dos to bring back, as they were; undoing a delete sends this. */
  readonly restore?: ReadonlyArray<Todo>;
}

export interface OutlinePlan {
  readonly changes: ReadonlyArray<OutlineChange>;
  /** A number puts the caret after that many characters. */
  readonly focus: { readonly key: string; readonly caret: "start" | "end" | number } | null;
  /** Fold state to set, by row key. */
  readonly collapsed?: { readonly key: string; readonly value: boolean };
}

export interface OutlineContext {
  readonly rows: ReadonlyArray<OutlineRow>;
  readonly todos: ReadonlyArray<ScopedTodo>;
  readonly newId: () => TodoId;
  /** The row's text as typed, which may be ahead of the server. */
  readonly text: string;
  readonly caret: number;
  /** The page's day, which a new top-level line goes on. */
  readonly day: IsoDate;
}

const compareSiblings = (left: Todo, right: Todo) =>
  left.orderKey < right.orderKey
    ? -1
    : left.orderKey > right.orderKey
      ? 1
      : left.id < right.id
        ? -1
        : 1;

/** A line's siblings; top-level lines are siblings only of the others on the same day. */
export function realSiblings(
  todos: ReadonlyArray<ScopedTodo>,
  environmentId: EnvironmentId,
  parentId: TodoId | null,
  day: IsoDate,
): ReadonlyArray<Todo> {
  return todos
    .filter(
      (scoped) =>
        scoped.environmentId === environmentId &&
        scoped.todo.parentId === parentId &&
        (parentId !== null || scoped.todo.day === day),
    )
    .map((scoped) => scoped.todo)
    .sort(compareSiblings);
}

/** An order key between two siblings; null when the keys leave no room, so the server places it. */
function keyBetween(before: Todo | undefined, after: Todo | undefined): string | null {
  return pinOrderKeyBetween(before?.orderKey ?? null, after?.orderKey ?? null);
}

export function withOrderKey(orderKey: string | null): { orderKey?: string } {
  return orderKey === null ? {} : { orderKey };
}

/** The row above at the same depth with no shallower row between, in the same environment. */
function previousSibling(rows: ReadonlyArray<OutlineRow>, index: number): OutlineRow | undefined {
  const row = rows[index]!;
  for (let at = index - 1; at >= 0; at--) {
    const candidate = rows[at]!;
    if (candidate.environmentId !== row.environmentId || candidate.depth < row.depth) return;
    if (candidate.depth === row.depth) return candidate;
  }
  return undefined;
}

function nextSibling(rows: ReadonlyArray<OutlineRow>, index: number): OutlineRow | undefined {
  const row = rows[index]!;
  for (let at = index + 1; at < rows.length; at++) {
    const candidate = rows[at]!;
    if (candidate.environmentId !== row.environmentId || candidate.depth < row.depth) return;
    if (candidate.depth === row.depth) return candidate;
  }
  return undefined;
}

function visibleParent(rows: ReadonlyArray<OutlineRow>, index: number): OutlineRow | undefined {
  const row = rows[index]!;
  for (let at = index - 1; at >= 0; at--) {
    const candidate = rows[at]!;
    if (candidate.environmentId !== row.environmentId) return;
    if (candidate.depth < row.depth) return candidate;
  }
  return undefined;
}

const sameThreadIds = (left: ReadonlyArray<ThreadId>, right: ReadonlyArray<ThreadId>): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index]);

const NOTHING: OutlinePlan = { changes: [], focus: null };

/** The day of a row's top-level ancestor; the row's own `day` is already that day in page rows. */
function outlineRowDay(
  todos: ReadonlyArray<ScopedTodo>,
  row: OutlineRow,
  fallback: IsoDate,
): IsoDate {
  const own = todos.filter((scoped) => scoped.environmentId === row.environmentId);
  const byId = new Map(own.map((scoped) => [scoped.todo.id, scoped.todo]));
  const seen = new Set<TodoId>();
  let current: Todo | undefined = row.todo;
  while (current !== undefined && current.parentId !== null && !seen.has(current.id)) {
    seen.add(current.id);
    current = byId.get(current.parentId);
  }
  return current?.day ?? row.day ?? fallback;
}

/** What a command changes and where focus goes next. Pure, so each key is a table row in tests. */
export function planOutlineCommand(
  command: OutlineCommand,
  rowKey: string,
  context: OutlineContext,
): OutlinePlan {
  const { rows, todos } = context;
  const index = rows.findIndex((row) => row.key === rowKey);
  const row = rows[index];
  if (row === undefined) return NOTHING;
  const { environmentId, todo } = row;
  const stay = { key: row.key, caret: "end" as const };
  const rowDay = outlineRowDay(todos, row, context.day);

  switch (command) {
    case "split": {
      if (context.text === "") {
        // Enter first demotes an empty to-do line to a plain note.
        if (todo.isTodo) {
          return {
            changes: [{ environmentId, upsert: { id: todo.id, isTodo: false } }],
            focus: { key: row.key, caret: "start" },
          };
        }
        // Enter on an empty indented tail line leaves one level instead of making empty children forever.
        const siblings = realSiblings(todos, environmentId, todo.parentId, rowDay);
        const parent = visibleParent(rows, index);
        if (
          todo.parentId !== null &&
          parent !== undefined &&
          parent.todo.id === todo.parentId &&
          siblings.at(-1)?.id === todo.id
        ) {
          const parentSiblings = realSiblings(todos, environmentId, parent.todo.parentId, rowDay);
          const parentAt = parentSiblings.findIndex((sibling) => sibling.id === parent.todo.id);
          return {
            changes: [
              {
                environmentId,
                upsert: {
                  id: todo.id,
                  parentId: parent.todo.parentId,
                  ...withOrderKey(keyBetween(parent.todo, parentSiblings[parentAt + 1])),
                },
              },
            ],
            focus: { key: row.key, caret: "start" },
          };
        }
      }
      const id = context.newId();
      const before = context.text.slice(0, context.caret).trimEnd();
      const after = context.text.slice(context.caret).trimStart();
      const fields = { projectId: todo.projectId, day: rowDay, isTodo: todo.isTodo };
      // At the start of a non-empty line the new to-do goes above, and the caret stays put.
      if (context.caret === 0 && context.text !== "") {
        const siblings = realSiblings(todos, environmentId, todo.parentId, rowDay);
        const at = siblings.findIndex((sibling) => sibling.id === todo.id);
        return {
          changes: [
            {
              environmentId,
              upsert: {
                id,
                parentId: todo.parentId,
                ...withOrderKey(keyBetween(siblings[at - 1], todo)),
                text: "",
                ...fields,
              },
            },
          ],
          focus: { key: row.key, caret: "start" },
        };
      }
      const beforeMentions = syncTodoMentionThreadIds(before, todo.text, todo.mentionThreadIds);
      const afterMentions = extractInlineTodoMentionIds(after);
      const beforeChanged =
        before !== todo.text || !sameThreadIds(beforeMentions, todo.mentionThreadIds);
      const textChange = beforeChanged
        ? [
            {
              environmentId,
              upsert: {
                id: todo.id,
                text: before,
                ...(sameThreadIds(beforeMentions, todo.mentionThreadIds)
                  ? {}
                  : { mentionThreadIds: beforeMentions }),
              },
            },
          ]
        : [];
      const afterMentionField = afterMentions.length > 0 ? { mentionThreadIds: afterMentions } : {};
      // An open parent takes the new line as its first child, as in other outliners.
      if (row.visibleChildCount > 0 && !row.collapsed) {
        const first = realSiblings(todos, environmentId, todo.id, rowDay)[0];
        return {
          changes: [
            ...textChange,
            {
              environmentId,
              upsert: {
                id,
                parentId: todo.id,
                ...withOrderKey(keyBetween(undefined, first)),
                text: after,
                ...afterMentionField,
                ...fields,
              },
            },
          ],
          focus: { key: todoKey(environmentId, id), caret: "start" },
        };
      }
      const siblings = realSiblings(todos, environmentId, todo.parentId, rowDay);
      const at = siblings.findIndex((sibling) => sibling.id === todo.id);
      return {
        changes: [
          ...textChange,
          {
            environmentId,
            upsert: {
              id,
              parentId: todo.parentId,
              ...withOrderKey(keyBetween(todo, siblings[at + 1])),
              text: after,
              ...afterMentionField,
              ...fields,
            },
          },
        ],
        focus: { key: todoKey(environmentId, id), caret: "start" },
      };
    }
    case "removeEmpty": {
      if (context.text !== "" || row.childCount > 0) return NOTHING;
      const previous = rows[index - 1] ?? rows[index + 1];
      return {
        changes: [{ environmentId, deleteId: todo.id }],
        focus: previous === undefined ? null : { key: previous.key, caret: "end" },
      };
    }
    case "mergeUp": {
      const previous = rows[index - 1];
      if (
        previous === undefined ||
        previous.environmentId !== environmentId ||
        context.caret !== 0
      ) {
        return NOTHING;
      }
      const mergedText = previous.todo.text + context.text;
      const mergedMentions = [
        ...new Set([
          ...syncTodoMentionThreadIds(
            mergedText,
            previous.todo.text,
            previous.todo.mentionThreadIds,
          ),
          ...syncTodoMentionThreadIds(context.text, todo.text, todo.mentionThreadIds),
        ]),
      ];
      const previousIsAncestor = (() => {
        let parentId = todo.parentId;
        while (parentId !== null) {
          if (parentId === previous.todo.id) return true;
          parentId =
            todos.find(
              (scoped) => scoped.environmentId === environmentId && scoped.todo.id === parentId,
            )?.todo.parentId ?? null;
        }
        return false;
      })();
      const children = realSiblings(todos, environmentId, todo.id, rowDay);
      const childMoves: OutlineChange[] = [];
      if (!previousIsAncestor) {
        let lastKey =
          realSiblings(todos, environmentId, previous.todo.id, rowDay).at(-1)?.orderKey ?? null;
        for (const child of children) {
          const orderKey = pinOrderKeyBetween(lastKey, null);
          if (orderKey !== null) lastKey = orderKey;
          childMoves.push({
            environmentId,
            upsert: { id: child.id, parentId: previous.todo.id, ...withOrderKey(orderKey) },
          });
        }
      } else {
        for (const child of children) {
          childMoves.push({ environmentId, upsert: { id: child.id, parentId: todo.parentId } });
        }
      }
      return {
        changes: [
          {
            environmentId,
            upsert: {
              id: previous.todo.id,
              text: mergedText,
              ...(sameThreadIds(mergedMentions, previous.todo.mentionThreadIds)
                ? {}
                : { mentionThreadIds: mergedMentions }),
            },
          },
          ...childMoves,
          { environmentId, deleteId: todo.id },
        ],
        focus: { key: previous.key, caret: previous.todo.text.length },
        ...(previous.collapsed ? { collapsed: { key: previous.key, value: false } } : {}),
      };
    }
    case "mergeDown": {
      const next = rows[index + 1];
      if (
        next === undefined ||
        next.environmentId !== environmentId ||
        next.childCount > 0 ||
        context.caret !== context.text.length
      ) {
        return NOTHING;
      }
      const mergedText = context.text + next.todo.text;
      const mergedMentions = [
        ...new Set([
          ...syncTodoMentionThreadIds(mergedText, todo.text, todo.mentionThreadIds),
          ...syncTodoMentionThreadIds(next.todo.text, next.todo.text, next.todo.mentionThreadIds),
        ]),
      ];
      return {
        changes: [
          {
            environmentId,
            upsert: {
              id: todo.id,
              text: mergedText,
              ...(sameThreadIds(mergedMentions, todo.mentionThreadIds)
                ? {}
                : { mentionThreadIds: mergedMentions }),
            },
          },
          { environmentId, deleteId: next.todo.id },
        ],
        focus: { key: row.key, caret: context.text.length },
      };
    }
    case "cycleTodo":
      return {
        changes: [
          {
            environmentId,
            upsert: !todo.isTodo
              ? { id: todo.id, isTodo: true }
              : todo.completedAt === null
                ? { id: todo.id, completed: true }
                : { id: todo.id, isTodo: false },
          },
        ],
        focus: stay,
      };
    case "delete": {
      const next = rows.slice(index + 1).find((candidate) => candidate.depth <= row.depth);
      const target = next ?? rows[index - 1];
      return {
        changes: [{ environmentId, deleteId: todo.id }],
        focus: target === undefined ? null : { key: target.key, caret: "end" },
      };
    }
    case "indent": {
      const parent = previousSibling(rows, index);
      if (parent === undefined) return NOTHING;
      const children = realSiblings(todos, environmentId, parent.todo.id, rowDay);
      return {
        changes: [
          {
            environmentId,
            upsert: {
              id: todo.id,
              parentId: parent.todo.id,
              ...withOrderKey(keyBetween(children.at(-1), undefined)),
            },
          },
        ],
        focus: stay,
        ...(parent.collapsed ? { collapsed: { key: parent.key, value: false } } : {}),
      };
    }
    case "outdent": {
      const parent = visibleParent(rows, index);
      if (parent === undefined || parent.todo.id !== todo.parentId) return NOTHING;
      const siblings = realSiblings(todos, environmentId, parent.todo.parentId, rowDay);
      const at = siblings.findIndex((sibling) => sibling.id === parent.todo.id);
      return {
        changes: [
          {
            environmentId,
            upsert: {
              id: todo.id,
              parentId: parent.todo.parentId,
              ...withOrderKey(keyBetween(parent.todo, siblings[at + 1])),
            },
          },
        ],
        focus: stay,
      };
    }
    case "moveUp":
    case "moveDown": {
      const neighbor =
        command === "moveUp" ? previousSibling(rows, index) : nextSibling(rows, index);
      if (neighbor === undefined || neighbor.todo.parentId !== todo.parentId) return NOTHING;
      const siblings = realSiblings(todos, environmentId, todo.parentId, rowDay).filter(
        (sibling) => sibling.id !== todo.id,
      );
      const at = siblings.findIndex((sibling) => sibling.id === neighbor.todo.id);
      const orderKey =
        command === "moveUp"
          ? keyBetween(siblings[at - 1], neighbor.todo)
          : keyBetween(neighbor.todo, siblings[at + 1]);
      if (orderKey === null) return NOTHING;
      return { changes: [{ environmentId, upsert: { id: todo.id, orderKey } }], focus: stay };
    }
    case "collapse":
    case "expand":
      if (row.visibleChildCount === 0) return NOTHING;
      return {
        changes: [],
        focus: stay,
        collapsed: { key: row.key, value: command === "collapse" },
      };
    case "focusPrevious": {
      const target = rows[index - 1];
      return target === undefined
        ? NOTHING
        : { changes: [], focus: { key: target.key, caret: "end" } };
    }
    case "focusNext": {
      const target = rows[index + 1];
      return target === undefined
        ? NOTHING
        : { changes: [], focus: { key: target.key, caret: "end" } };
    }
    case "focusPreviousEnd": {
      const target = rows[index - 1];
      return target === undefined
        ? NOTHING
        : { changes: [], focus: { key: target.key, caret: "end" } };
    }
    case "focusNextStart": {
      const target = rows[index + 1];
      return target === undefined
        ? NOTHING
        : { changes: [], focus: { key: target.key, caret: "start" } };
    }
  }
}

/** Adds a new child line under `rowKey`, expanding the parent if folded, and focuses the child. */
export function planAddChild(rowKey: string, context: Omit<OutlineContext, "caret">): OutlinePlan {
  const row = context.rows.find((candidate) => candidate.key === rowKey);
  if (row === undefined) return NOTHING;
  const { environmentId, todo } = row;
  const children = realSiblings(context.todos, environmentId, todo.id, context.day);
  const id = context.newId();
  const basePlan: OutlinePlan = {
    changes: [
      {
        environmentId,
        upsert: {
          id,
          parentId: todo.id,
          ...withOrderKey(keyBetween(children.at(-1), undefined)),
          text: "",
          projectId: todo.projectId,
          day: todo.day,
          isTodo: todo.isTodo,
        },
      },
    ],
    focus: { key: todoKey(environmentId, id), caret: "start" },
    ...(row.collapsed ? { collapsed: { key: row.key, value: false } } : {}),
  };
  return includeUnsavedText(basePlan, row, context.text);
}

/** Adds the row's unsaved text to the first update of that row, so a structural key never drops it. */
export function includeUnsavedText(plan: OutlinePlan, row: OutlineRow, text: string): OutlinePlan {
  if (text === row.todo.text) return plan;
  const nextMentions = syncTodoMentionThreadIds(text, row.todo.text, row.todo.mentionThreadIds);
  const mentionPatch = sameThreadIds(nextMentions, row.todo.mentionThreadIds)
    ? {}
    : { mentionThreadIds: nextMentions };
  let merged = false;
  const changes = plan.changes.map((change) => {
    if (change.upsert?.id !== row.todo.id) return change;
    merged = true;
    return {
      ...change,
      upsert: { ...change.upsert, text, ...mentionPatch },
    };
  });
  return {
    ...plan,
    changes: merged
      ? changes
      : [
          {
            environmentId: row.environmentId,
            upsert: { id: row.todo.id, text, ...mentionPatch },
          },
          ...changes,
        ],
  };
}

/**
 * Where a dragged row lands: next to the row it was dropped on, under that row's parent, after it
 * when dragged downward. Null when the drop would not change anything or crosses environments.
 */
export function planDrop(
  rows: ReadonlyArray<OutlineRow>,
  todos: ReadonlyArray<ScopedTodo>,
  activeKey: string,
  overKey: string,
): OutlineChange | null {
  const from = rows.findIndex((row) => row.key === activeKey);
  const to = rows.findIndex((row) => row.key === overKey);
  if (from === -1 || to === -1 || from === to) return null;
  const active = rows[from]!;
  const over = rows[to]!;
  if (active.environmentId !== over.environmentId) return null;
  // Dropping a parent into its own subtree would make a cycle; the server refuses it too.
  if (to > from && rows.slice(from + 1, to + 1).every((row) => row.depth > active.depth)) {
    return null;
  }
  const siblings = realSiblings(
    todos,
    over.environmentId,
    over.todo.parentId,
    over.todo.day,
  ).filter((sibling) => sibling.id !== active.todo.id);
  const at = siblings.findIndex((sibling) => sibling.id === over.todo.id);
  const orderKey =
    from < to ? keyBetween(over.todo, siblings[at + 1]) : keyBetween(siblings[at - 1], over.todo);
  return {
    environmentId: over.environmentId,
    upsert: {
      id: active.todo.id,
      parentId: over.todo.parentId,
      ...(over.todo.parentId === null ? { day: over.todo.day } : {}),
      ...withOrderKey(orderKey),
    },
  };
}

/**
 * The gap a drag reaches, as an index into `rows` that the dragged row's subtree is lifted out of.
 * Null when the gap lies inside that subtree, the row is unknown, or the gap touches another
 * environment or day. `rows` should be one day's rows, so a drag never moves a line to another day.
 */
interface DropSlot {
  readonly active: OutlineRow;
  /** `rows` without the dragged row and its subtree. */
  readonly rest: ReadonlyArray<OutlineRow>;
  /** The dragged row lands before `rest[gap]`. */
  readonly gap: number;
  readonly day: IsoDate;
  /** The deepest level a row may take here: one below the row above, or its own level when folded. */
  readonly maxDepth: number;
}

function dropSlot(
  rows: ReadonlyArray<OutlineRow>,
  todos: ReadonlyArray<ScopedTodo>,
  activeKey: string,
  slotIndex: number,
): DropSlot | null {
  const from = rows.findIndex((row) => row.key === activeKey);
  if (from === -1 || slotIndex < 0 || slotIndex > rows.length) return null;
  const active = rows[from]!;
  let end = from;
  while (
    end + 1 < rows.length &&
    rows[end + 1]!.environmentId === active.environmentId &&
    rows[end + 1]!.depth > active.depth
  ) {
    end++;
  }
  if (slotIndex > from && slotIndex <= end) return null;
  const size = end - from + 1;
  const gap = slotIndex > end ? slotIndex - size : slotIndex;
  const rest = rows.filter((_, at) => at < from || at > end);
  const above = rest[gap - 1];
  const below = rest[gap];
  const days = rootDays(groupByEnvironment(todos).get(active.environmentId) ?? []);
  const activeDay = days.get(active.todo.id);
  if (activeDay === undefined) return null;
  for (const neighbor of [above, below]) {
    if (neighbor !== undefined && neighbor.environmentId !== active.environmentId) return null;
  }
  // A gap may belong to another day in the continuous stream. Moving a root line there moves its day.
  const day =
    (above === undefined ? undefined : days.get(above.todo.id)) ??
    (below === undefined ? undefined : days.get(below.todo.id)) ??
    activeDay;
  const maxDepth = above === undefined ? 0 : above.collapsed ? above.depth : above.depth + 1;
  return { active, rest, gap, day, maxDepth };
}

/** The deepest level a dragged row may take at a slot, or null when the drop is refused there. */
export function dropMaxDepth(
  rows: ReadonlyArray<OutlineRow>,
  todos: ReadonlyArray<ScopedTodo>,
  activeKey: string,
  slotIndex: number,
): number | null {
  return dropSlot(rows, todos, activeKey, slotIndex)?.maxDepth ?? null;
}

/**
 * The slot a dragged row reaches after moving `offsetY` pixels: the gap after the last other row
 * whose middle the dragged row's middle has passed. `heights` holds each row's height by key.
 */
export function dropSlotAtOffset(
  rows: ReadonlyArray<OutlineRow>,
  heights: ReadonlyMap<string, number>,
  activeKey: string,
  offsetY: number,
): number | null {
  const from = rows.findIndex((row) => row.key === activeKey);
  if (from === -1) return null;
  let top = 0;
  const middles = rows.map((row) => {
    const height = heights.get(row.key) ?? 0;
    const middle = top + height / 2;
    top += height;
    return middle;
  });
  const center = middles[from]! + offsetY;
  let slot = 0;
  middles.forEach((middle, at) => {
    if (at !== from && middle < center) slot = at + 1;
  });
  return slot;
}

/**
 * Where a dragged row lands when dropped in a gap of `rows` at `depth`. The depth is clamped to
 * `dropMaxDepth`. The new parent is the nearest row above at one level shallower, and the row takes
 * its place between the siblings on either side of the gap. Null when the drop is refused or would
 * leave the row where it is.
 */
export function planDropAt(
  rows: ReadonlyArray<OutlineRow>,
  todos: ReadonlyArray<ScopedTodo>,
  activeKey: string,
  slotIndex: number,
  depth: number,
): OutlineChange | null {
  const slot = dropSlot(rows, todos, activeKey, slotIndex);
  if (slot === null) return null;
  const { active, rest, gap, day, maxDepth } = slot;
  const level = Math.min(Math.max(Math.round(depth), 0), maxDepth);
  let parent: OutlineRow | undefined;
  if (level > 0) {
    for (let at = gap - 1; at >= 0 && parent === undefined; at--) {
      if (rest[at]!.depth < level) parent = rest[at];
    }
    if (
      parent === undefined ||
      parent.depth !== level - 1 ||
      parent.environmentId !== active.environmentId
    ) {
      return null;
    }
  }
  const parentId = parent?.todo.id ?? null;
  const placed = new Map(rest.map((row, at) => [row.todo.id, at]));
  const siblings = realSiblings(todos, active.environmentId, parentId, day).filter((sibling) =>
    placed.has(sibling.id),
  );
  const prev = siblings.filter((sibling) => placed.get(sibling.id)! < gap).at(-1);
  const next = siblings.find((sibling) => placed.get(sibling.id)! >= gap);
  const current = realSiblings(todos, active.environmentId, active.todo.parentId, day);
  const at = current.findIndex((sibling) => sibling.id === active.todo.id);
  if (at === -1) return null;
  if (
    parentId === active.todo.parentId &&
    prev?.id === current[at - 1]?.id &&
    next?.id === current[at + 1]?.id
  ) {
    return null;
  }
  return {
    environmentId: active.environmentId,
    upsert: {
      id: active.todo.id,
      parentId,
      ...(parentId === null ? { day } : {}),
      ...withOrderKey(keyBetween(prev, next)),
    },
  };
}

/** A change applied locally before the server confirms it. */
export interface PendingTodo {
  readonly todo: ScopedTodo | null;
  /** The server answered; the entry lasts until the server's list next changes. */
  readonly settledAgainst: ReadonlyArray<ScopedTodo> | null;
}

/** One request per to-do: upserts of the same to-do in one plan are sent as one. */
export function mergeOutlineChanges(
  changes: ReadonlyArray<OutlineChange>,
): ReadonlyArray<OutlineChange> {
  const merged = new Map<string, OutlineChange>();
  for (const [at, change] of changes.entries()) {
    if (change.restore !== undefined) {
      merged.set(`restore:${at}`, change);
      continue;
    }
    const id = change.upsert?.id ?? change.deleteId;
    if (id === undefined) continue;
    const key = todoKey(change.environmentId, id);
    const existing = merged.get(key);
    merged.set(
      key,
      existing?.upsert !== undefined && change.upsert !== undefined
        ? { environmentId: change.environmentId, upsert: { ...existing.upsert, ...change.upsert } }
        : change,
    );
  }
  return [...merged.values()];
}

/** `current` with the entries of changes just sent, shown until the server answers. */
export function startPending(
  current: ReadonlyMap<string, PendingTodo>,
  entries: ReadonlyArray<readonly [string, ScopedTodo | null]>,
): ReadonlyMap<string, PendingTodo> {
  const next = new Map(current);
  for (const [key, todo] of entries) next.set(key, { todo, settledAgainst: null });
  return next;
}

/**
 * `current` once the server answered for `keys`: a failure drops them, a success keeps them until
 * the server's list moves on from `server`, so the row does not flicker before the change arrives.
 */
export function settlePending(
  current: ReadonlyMap<string, PendingTodo>,
  keys: ReadonlyArray<string>,
  succeeded: boolean,
  server: ReadonlyArray<ScopedTodo>,
): ReadonlyMap<string, PendingTodo> {
  if (!keys.some((key) => current.has(key))) return current;
  const next = new Map(current);
  for (const key of keys) {
    const entry = next.get(key);
    if (entry === undefined) continue;
    if (succeeded) next.set(key, { ...entry, settledAgainst: server });
    else next.delete(key);
  }
  return next;
}

/** The server's list with pending local changes on top. */
export function applyPending(
  server: ReadonlyArray<ScopedTodo>,
  pending: ReadonlyMap<string, PendingTodo>,
): ReadonlyArray<ScopedTodo> {
  const live = [...pending].filter(
    ([, entry]) => entry.settledAgainst === null || entry.settledAgainst === server,
  );
  if (live.length === 0) return server;
  const byKey = new Map(server.map((scoped) => [keyOf(scoped), scoped]));
  for (const [key, entry] of live) {
    if (entry.todo === null) byKey.delete(key);
    else byKey.set(key, entry.todo);
  }
  return [...byKey.values()];
}

/** Pending entries for `change`, built from the to-do as the page shows it now. */
export function pendingFor(
  change: OutlineChange,
  shown: ReadonlyArray<ScopedTodo>,
  now: string,
): ReadonlyArray<readonly [string, ScopedTodo | null]> {
  if (change.restore !== undefined) {
    return change.restore.map(
      (todo) =>
        [
          todoKey(change.environmentId, todo.id),
          { environmentId: change.environmentId, todo },
        ] as const,
    );
  }
  if (change.deleteId !== undefined) {
    const descendants = new Set<TodoId>([change.deleteId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const scoped of shown) {
        if (scoped.environmentId !== change.environmentId) continue;
        const { id, parentId } = scoped.todo;
        if (parentId !== null && descendants.has(parentId) && !descendants.has(id)) {
          descendants.add(id);
          grew = true;
        }
      }
    }
    return [...descendants].map((id) => [todoKey(change.environmentId, id), null] as const);
  }
  const input = change.upsert;
  if (input === undefined) return [];
  const key = todoKey(change.environmentId, input.id);
  const current = shown.find((scoped) => keyOf(scoped) === key)?.todo;
  const base: Todo = current ?? {
    id: input.id,
    parentId: null,
    orderKey: "",
    text: "",
    notes: null,
    projectId: null,
    day: input.day ?? "",
    isTodo: true,
    remindAt: null,
    reminderFiredAt: null,
    completedAt: null,
    completedBy: null,
    threadId: null,
    mentionThreadIds: [],
    autoComplete: true,
    createdAt: now,
    updatedAt: now,
  };
  const { completed, id: _id, ...fields } = input;
  const orderKey =
    fields.orderKey ??
    (current !== undefined && fields.parentId === undefined
      ? current.orderKey
      : // Without a key the server puts it last among its new siblings; show it there too.
        "z".repeat(64));
  const completedFields =
    fields.isTodo === false
      ? { completedAt: null, completedBy: null }
      : completed === undefined
        ? {}
        : completed
          ? {
              completedAt: base.completedAt ?? now,
              completedBy: base.completedBy ?? ("user" as const),
            }
          : { completedAt: null, completedBy: null };
  // Mirrors TodoService.upsert: a moved or cleared reminder has not fired.
  const reminderFields =
    fields.remindAt === undefined || fields.remindAt === base.remindAt
      ? {}
      : { reminderFiredAt: null };
  return [
    [
      key,
      {
        environmentId: change.environmentId,
        todo: {
          ...base,
          ...fields,
          orderKey,
          ...completedFields,
          ...reminderFields,
          updatedAt: now,
        },
      },
    ],
  ];
}
