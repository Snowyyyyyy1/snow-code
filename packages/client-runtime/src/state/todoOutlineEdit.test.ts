import type { ScopedTodo } from "./todos.ts";
import { EnvironmentId, type Todo, TodoId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyPending,
  buildOutline,
  pendingFor,
  type OutlineChange,
  type PendingTodo,
} from "./todoOutline.ts";
import {
  EMPTY_OUTLINE_HISTORY,
  invertChanges,
  outlineAncestors,
  outlineMarkdown,
  parsePastedLines,
  planBatch,
  planPaste,
  recordOutlineStep,
  takeOutlineStep,
} from "./todoOutlineEdit.ts";

const environmentId = EnvironmentId.make("home");
const day = "2026-12-04";

const scoped = (id: string, overrides: Partial<Todo> = {}): ScopedTodo => ({
  environmentId,
  todo: {
    id: TodoId.make(id),
    parentId: null,
    orderKey: id,
    text: id,
    notes: null,
    projectId: null,
    day,
    isTodo: true,
    remindAt: null,
    reminderFiredAt: null,
    completedAt: null,
    completedBy: null,
    threadId: null,
    mentionThreadIds: [],
    autoComplete: true,
    createdAt: "2026-12-04T00:00:00.000Z",
    updatedAt: "2026-12-04T00:00:00.000Z",
    ...overrides,
  },
});

const outline = (todos: ReadonlyArray<ScopedTodo>) =>
  buildOutline(todos, { day, project: null, collapsed: new Set() });

/** The outline after `changes`, as the page shows it before the server answers. */
const apply = (todos: ReadonlyArray<ScopedTodo>, changes: ReadonlyArray<OutlineChange>) => {
  let current = todos;
  for (const change of changes) {
    const pending = new Map<string, PendingTodo>(
      pendingFor(change, current, "now").map(([key, todo]) => [
        key,
        { todo, settledAgainst: null },
      ]),
    );
    current = applyPending(current, pending);
  }
  return current;
};

const texts = (todos: ReadonlyArray<ScopedTodo>) =>
  outline(todos).map((row) => `${"  ".repeat(row.depth)}${row.todo.text}`);

let ids = 0;
const newId = () => TodoId.make(`n${++ids}`);

describe("invertChanges", () => {
  const todos = [scoped("b", { text: "first" }), scoped("c", { parentId: TodoId.make("b") })];

  it("undoes a text edit, a new line, and a delete with its children", () => {
    const changes: OutlineChange[] = [
      { environmentId, upsert: { id: TodoId.make("b"), text: "edited" } },
      { environmentId, upsert: { id: TodoId.make("n"), text: "new", parentId: null, day } },
    ];
    const after = apply(todos, changes);
    expect(texts(apply(after, invertChanges(changes, todos)))).toEqual(texts(todos));

    const deleted: OutlineChange[] = [{ environmentId, deleteId: TodoId.make("b") }];
    const inverse = invertChanges(deleted, todos);
    expect(inverse[0]?.restore?.map((todo) => todo.id)).toEqual(["b", "c"]);
    expect(texts(apply(apply(todos, deleted), inverse))).toEqual(texts(todos));
  });

  it("puts back completion when a done to-do is made a note", () => {
    const done = [scoped("b", { completedAt: "2026-12-04T01:00:00.000Z" })];
    const inverse = invertChanges(
      [{ environmentId, upsert: { id: TodoId.make("b"), isTodo: false } }],
      done,
    );
    expect(inverse[0]?.upsert).toEqual({ id: "b", isTodo: true, completed: true });
  });

  it("redoes what undo reversed", () => {
    const edit: OutlineChange[] = [{ environmentId, deleteId: TodoId.make("b") }];
    let history = recordOutlineStep(EMPTY_OUTLINE_HISTORY, "edit", invertChanges(edit, todos));
    let state = apply(todos, edit);
    const undo = takeOutlineStep(history, "undo")!;
    history = recordOutlineStep(undo.history, "undo", invertChanges(undo.step, state));
    state = apply(state, undo.step);
    expect(texts(state)).toEqual(texts(todos));
    const redo = takeOutlineStep(history, "redo")!;
    expect(texts(apply(state, redo.step))).toEqual([]);
    expect(takeOutlineStep(redo.history, "redo")).toBeNull();
  });
});

describe("paste", () => {
  it("reads nesting, bullets, and checkboxes", () => {
    expect(parsePastedLines("one")).toBeNull();
    expect(parsePastedLines("- plan\n  - [ ] call\n  - [x] mail\n    note\nnext")).toEqual([
      { depth: 0, text: "plan", isTodo: false, completed: false },
      { depth: 1, text: "call", isTodo: true, completed: false },
      { depth: 1, text: "mail", isTodo: true, completed: true },
      { depth: 2, text: "note", isTodo: false, completed: false },
      { depth: 0, text: "next", isTodo: false, completed: false },
    ]);
  });

  it("splits the row at the caret and nests the pasted lines after it", () => {
    const todos = [scoped("b", { text: "ab" }), scoped("d", { text: "after" })];
    const plan = planPaste(
      "home|b",
      { rows: outline(todos), todos, newId, text: "ab", caret: 1, day },
      parsePastedLines("x\ny\n  z")!,
    )!;
    expect(texts(apply(todos, plan.changes))).toEqual(["ax", "y", "  zb", "after"]);
    expect(plan.focus?.caret).toBe(1);
  });
});

describe("outlineMarkdown", () => {
  it("lists a line and its children, folded or not", () => {
    const todos = [
      scoped("b", { text: "plan", isTodo: false }),
      scoped("c", { text: "call", parentId: TodoId.make("b") }),
      scoped("d", {
        text: "mail",
        parentId: TodoId.make("b"),
        completedAt: "2026-12-04T01:00:00.000Z",
      }),
    ];
    expect(outlineMarkdown(todos, [todos[0]!])).toBe("- plan\n  - [ ] call\n  - [x] mail");
  });
});

describe("zoom", () => {
  const todos = [
    scoped("b", { text: "top" }),
    scoped("c", { text: "mid", parentId: TodoId.make("b") }),
    scoped("d", { text: "leaf", parentId: TodoId.make("c") }),
  ];

  it("shows only what is under the zoomed line, from depth 0", () => {
    const rows = buildOutline(todos, {
      day,
      project: null,
      collapsed: new Set(),
      zoom: { environmentId, id: TodoId.make("b") },
    });
    expect(rows.map((row) => [row.todo.text, row.depth])).toEqual([
      ["mid", 0],
      ["leaf", 1],
    ]);
    expect(
      outlineAncestors(todos, { environmentId, id: TodoId.make("c") }).map((t) => t.text),
    ).toEqual(["top", "mid"]);
  });
});

describe("planBatch", () => {
  const todos = [scoped("b"), scoped("c"), scoped("d"), scoped("e")];
  const context = {
    rows: outline(todos),
    todos,
    newId,
    day,
    now: "now",
    rebuild: outline,
  };

  it("indents a run of siblings under the line above", () => {
    const changes = planBatch("indent", new Set(["home|c", "home|d"]), context);
    expect(texts(apply(todos, changes))).toEqual(["b", "  c", "  d", "e"]);
  });

  it("moves a block as one and stops at the edge", () => {
    expect(
      texts(apply(todos, planBatch("moveUp", new Set(["home|c", "home|d"]), context))),
    ).toEqual(["c", "d", "b", "e"]);
    expect(planBatch("moveUp", new Set(["home|b", "home|c"]), context)).toEqual([]);
  });

  it("gives the whole block one to-do state", () => {
    const mixed = [scoped("b", { isTodo: false }), scoped("c")];
    const changes = planBatch("cycleTodo", new Set(["home|b", "home|c"]), {
      ...context,
      rows: outline(mixed),
      todos: mixed,
    });
    expect(changes.map((change) => change.upsert)).toEqual([
      { id: "b", isTodo: true },
      { id: "c", isTodo: true },
    ]);
  });
});
