import type { ScopedTodo } from "./todos.ts";
import {
  encodeInlineTodoMention,
  EnvironmentId,
  ThreadId,
  type Todo,
  TodoId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyPending,
  buildOutline,
  pendingFor,
  includeUnsavedText,
  leftoverTodos,
  dropMaxDepth,
  dropSlotAtOffset,
  planAddChild,
  planDrop,
  planDropAt,
  planMoveToDay,
  planOutlineCommand,
  resolveOutlineKey,
  todoKey,
} from "./todoOutline.ts";

const environmentId = EnvironmentId.make("home");
const otherEnvironmentId = EnvironmentId.make("vps");
const day = "2026-12-04";

const todo = (id: string, overrides: Partial<Todo> = {}): Todo => ({
  id: TodoId.make(id),
  parentId: null,
  orderKey: id,
  text: id,
  notes: null,
  projectId: null,
  day: "2026-12-04",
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
});

const scoped = (id: string, overrides: Partial<Todo> = {}, env = environmentId): ScopedTodo => ({
  environmentId: env,
  todo: todo(id, overrides),
});

const outline = (todos: ReadonlyArray<ScopedTodo>) =>
  buildOutline(todos, { day, project: null, collapsed: new Set() });

const commandOptions = (
  rows: ReturnType<typeof outline>,
  todos: ReadonlyArray<ScopedTodo>,
  text: string,
  caret = text.length,
) => ({
  rows,
  todos,
  newId: () => TodoId.make("new"),
  text,
  caret,
  day,
});

describe("resolveOutlineKey", () => {
  it("maps outline editing keys without stealing plain browser shortcuts", () => {
    const base = { mod: false, shift: false, alt: false, caretAtStart: false, empty: false };
    expect(resolveOutlineKey({ ...base, key: "Enter" })).toBe("split");
    expect(resolveOutlineKey({ ...base, key: "Enter", mod: true })).toBe("cycleTodo");
    expect(resolveOutlineKey({ ...base, key: "Backspace", caretAtStart: true })).toBe("mergeUp");
    expect(resolveOutlineKey({ ...base, key: "Backspace", caretAtStart: true, empty: true })).toBe(
      "removeEmpty",
    );
    expect(resolveOutlineKey({ ...base, key: "Tab" })).toBe("indent");
    expect(resolveOutlineKey({ ...base, key: "Tab", shift: true })).toBe("outdent");
    expect(resolveOutlineKey({ ...base, key: "ArrowUp", mod: true, shift: true })).toBe("moveUp");
    expect(resolveOutlineKey({ ...base, key: "Backspace", mod: true, shift: true })).toBe("delete");
    expect(resolveOutlineKey({ ...base, key: "Enter", alt: true })).toBeNull();
    expect(resolveOutlineKey({ ...base, key: "Delete", caretAtEnd: true })).toBe("mergeDown");
    expect(resolveOutlineKey({ ...base, key: "Delete" })).toBeNull();
    expect(resolveOutlineKey({ ...base, key: "ArrowRight", alt: true, caretAtEnd: true })).toBe(
      "zoomIn",
    );
    expect(resolveOutlineKey({ ...base, key: "ArrowRight", alt: true })).toBeNull();
    expect(resolveOutlineKey({ ...base, key: "Escape" })).toBe("selectBlock");
  });
});

describe("mergeDown", () => {
  it("joins the next line onto the end of this one", () => {
    const todos = [
      scoped("a", { text: "ab", orderKey: "b" }),
      scoped("z", { text: "cd", orderKey: "u" }),
    ];
    const plan = planOutlineCommand(
      "mergeDown",
      "home|a",
      commandOptions(outline(todos), todos, "ab"),
    );
    expect(plan.changes).toEqual([
      { environmentId, upsert: { id: "a", text: "abcd" } },
      { environmentId, deleteId: "z" },
    ]);
    expect(plan.focus).toEqual({ key: "home|a", caret: 2 });
  });
});

describe("planOutlineCommand", () => {
  it("splits at the caret and focuses the new sibling at the start", () => {
    const todos = [
      scoped("a", { text: "alpha beta", orderKey: "b" }),
      scoped("z", { orderKey: "u" }),
    ];
    const rows = outline(todos);
    const plan = planOutlineCommand(
      "split",
      rows[0]!.key,
      commandOptions(rows, todos, "alpha beta", 5),
    );

    expect(plan.changes).toEqual([
      { environmentId, upsert: { id: TodoId.make("a"), text: "alpha" } },
      {
        environmentId,
        upsert: {
          id: TodoId.make("new"),
          text: "beta",
          parentId: null,
          orderKey: "l",
          projectId: null,
          day,
          isTodo: true,
        },
      },
    ]);
    expect(plan.focus).toEqual({ key: `${environmentId}|new`, caret: "start" });
  });

  it("indents under the previous visible row and starts after its existing children", () => {
    const parentId = TodoId.make("parent");
    const todos = [
      scoped("parent", { orderKey: "b" }),
      scoped("child", { parentId, orderKey: "n" }),
      scoped("move", { orderKey: "u" }),
    ];
    const rows = buildOutline(todos, {
      day,
      project: null,
      collapsed: new Set([`${environmentId}|parent`]),
    });
    const plan = planOutlineCommand("indent", rows[1]!.key, commandOptions(rows, todos, "move"));

    expect(plan.changes).toEqual([
      {
        environmentId,
        upsert: { id: TodoId.make("move"), parentId, orderKey: "u" },
      },
    ]);
    expect(plan.collapsed).toEqual({ key: rows[0]!.key, value: false });
  });

  it("moves a row before its previous sibling using fractional ordering", () => {
    const todos = [
      scoped("a", { orderKey: "b" }),
      scoped("b", { orderKey: "n" }),
      scoped("c", { orderKey: "u" }),
    ];
    const rows = outline(todos);
    const plan = planOutlineCommand("moveUp", rows[2]!.key, commandOptions(rows, todos, "c"));

    expect(plan.changes).toEqual([
      { environmentId, upsert: { id: TodoId.make("c"), orderKey: "h" } },
    ]);
    expect(plan.focus).toEqual({ key: rows[2]!.key, caret: "end" });
  });

  it("marks an uncompleted todo complete without touching completedBy", () => {
    const todos = [scoped("a")];
    const rows = outline(todos);
    const plan = planOutlineCommand("cycleTodo", rows[0]!.key, commandOptions(rows, todos, "a"));

    expect(plan.changes).toEqual([
      { environmentId, upsert: { id: TodoId.make("a"), completed: true } },
    ]);
  });
});

describe("day pages", () => {
  it("shows a day's lines with their children, even a child not yet moved with its parent", () => {
    const moved = TodoId.make("moved");
    const todos = [
      scoped("today", { orderKey: "b" }),
      scoped("moved", { orderKey: "n", day: "2026-12-05" }),
      scoped("child", { parentId: moved, day }),
    ];
    expect(outline(todos).map((row) => row.todo.id)).toEqual(["today"]);
    expect(
      buildOutline(todos, { day: "2026-12-05", project: null, collapsed: new Set() }).map(
        (row) => row.todo.id,
      ),
    ).toEqual(["moved", "child"]);
  });

  it("orders a new line among the page's own lines, not other days'", () => {
    const todos = [
      scoped("a", { orderKey: "b" }),
      scoped("elsewhere", { orderKey: "n", day: "2026-12-05" }),
    ];
    const rows = outline(todos);
    const plan = planOutlineCommand("split", rows[0]!.key, commandOptions(rows, todos, "a"));
    expect(plan.changes[0]!.upsert).toMatchObject({ parentId: null, day });
    expect(plan.changes[0]!.upsert!.orderKey! > "b").toBe(true);
  });

  it("lists open to-dos from earlier days, latest day first, but not notes or done ones", () => {
    const old = TodoId.make("old");
    const todos = [
      scoped("old", { day: "2026-12-01" }),
      scoped("old-child", { parentId: old, day: "2026-12-01" }),
      scoped("yesterday", { day: "2026-12-03" }),
      scoped("note", { day: "2026-12-03", isTodo: false }),
      scoped("done", { day: "2026-12-03", completedAt: "2026-12-03T10:00:00.000Z" }),
      scoped("today", { day }),
    ];
    expect(
      leftoverTodos(todos, { today: day, project: null }).map((entry) => entry.todo.id),
    ).toEqual(["yesterday", "old", "old-child"]);
  });

  it("moves a line to the end of another day at the top level", () => {
    expect(
      planMoveToDay(environmentId, todo("a", { parentId: TodoId.make("p") }), "2026-12-07"),
    ).toEqual({
      environmentId,
      upsert: { id: TodoId.make("a"), parentId: null, day: "2026-12-07" },
    });
  });

  it("cycles a line from text to to-do to done and back to text", () => {
    const next = (overrides: Partial<Todo>) => {
      const todos = [scoped("a", overrides)];
      const rows = outline(todos);
      return planOutlineCommand("cycleTodo", rows[0]!.key, commandOptions(rows, todos, "a"))
        .changes[0]!.upsert;
    };
    expect(next({ isTodo: false })).toEqual({ id: TodoId.make("a"), isTodo: true });
    expect(next({})).toEqual({ id: TodoId.make("a"), completed: true });
    expect(next({ completedAt: "2026-12-04T10:00:00.000Z" })).toEqual({
      id: TodoId.make("a"),
      isTodo: false,
    });
  });

  it("merges a line into the one above when Backspace is pressed at its start", () => {
    const todos = [scoped("a", { text: "buy ", orderKey: "b" }), scoped("b", { orderKey: "n" })];
    const rows = outline(todos);
    const plan = planOutlineCommand(
      "mergeUp",
      rows[1]!.key,
      commandOptions(rows, todos, "milk", 0),
    );
    expect(plan.changes).toEqual([
      { environmentId, upsert: { id: TodoId.make("a"), text: "buy milk" } },
      { environmentId, deleteId: TodoId.make("b") },
    ]);
    expect(plan.focus).toEqual({ key: rows[0]!.key, caret: 4 });
  });
});

describe("drag planning and optimistic state", () => {
  it("plans a same-environment drop into the target row's sibling list", () => {
    const parentId = TodoId.make("parent");
    const todos = [
      scoped("dragged", { orderKey: "b" }),
      scoped("parent", { orderKey: "n" }),
      scoped("target", { parentId, orderKey: "u" }),
    ];
    const rows = outline(todos);

    expect(planDrop(rows, todos, rows[0]!.key, rows[2]!.key)).toEqual({
      environmentId,
      upsert: { id: TodoId.make("dragged"), parentId, orderKey: "x" },
    });
  });

  it("refuses drops across environments and into the dragged subtree", () => {
    const draggedId = TodoId.make("dragged");
    const todos = [
      scoped("dragged"),
      scoped("child", { parentId: draggedId }),
      scoped("other", {}, otherEnvironmentId),
    ];
    const rows = outline(todos);

    expect(planDrop(rows, todos, rows[0]!.key, rows[1]!.key)).toBeNull();
    expect(planDrop(rows, todos, rows[0]!.key, rows[2]!.key)).toBeNull();
  });

  it("keeps optimistic edits until a server snapshot includes them", () => {
    const todos = [scoped("a", { text: "server" })];
    const key = `${environmentId}|a`;
    const optimistic = applyPending(
      todos,
      new Map([[key, { todo: scoped("a", { text: "local" }), settledAgainst: null }]]),
    );
    expect(optimistic[0]!.todo.text).toBe("local");

    const sameServerSnapshot = applyPending(
      todos,
      new Map([[key, { todo: scoped("a", { text: "local" }), settledAgainst: todos }]]),
    );
    expect(sameServerSnapshot[0]!.todo.text).toBe("local");

    const nextServerSnapshot = [scoped("a", { text: "server" })];
    const settled = applyPending(
      nextServerSnapshot,
      new Map([[key, { todo: scoped("a", { text: "local" }), settledAgainst: todos }]]),
    );
    expect(settled[0]!.todo.text).toBe("server");
  });

  it("optimistically hides a deleted row's whole subtree", () => {
    const parentId = TodoId.make("parent");
    const childId = TodoId.make("child");
    const todos = [
      scoped("parent"),
      scoped("child", { parentId }),
      scoped("grandchild", { parentId: childId }),
    ];
    const entries = pendingFor(
      { environmentId, deleteId: parentId },
      todos,
      "2026-12-04T12:00:00.000Z",
    );
    const optimistic = applyPending(
      todos,
      new Map(entries.map(([key, todo]) => [key, { todo, settledAgainst: null }])),
    );

    expect(optimistic).toEqual([]);
  });

  it("predicts a moved reminder as not yet fired, as the server does", () => {
    const todos = [
      scoped("a", {
        remindAt: "2026-12-04T11:00:00.000Z",
        reminderFiredAt: "2026-12-04T11:00:02.000Z",
      }),
    ];
    const pending = (remindAt: string | null) =>
      pendingFor(
        { environmentId, upsert: { id: TodoId.make("a"), remindAt } },
        todos,
        "2026-12-04T12:00:00.000Z",
      )[0]![1]!.todo;

    expect(pending("2026-12-04T13:00:00.000Z").reminderFiredAt).toBeNull();
    expect(pending(null).reminderFiredAt).toBeNull();
    expect(pending("2026-12-04T11:00:00.000Z").reminderFiredAt).toBe("2026-12-04T11:00:02.000Z");
  });

  it("merges unsaved text into a structural update instead of overwriting it", () => {
    const todos = [scoped("a", { text: "server" }), scoped("b")];
    const rows = outline(todos);
    const plan = planOutlineCommand(
      "moveDown",
      rows[0]!.key,
      commandOptions(rows, todos, "edited"),
    );
    const merged = includeUnsavedText(plan, rows[0]!, "edited");

    expect(merged.changes).toEqual([
      { environmentId, upsert: { id: TodoId.make("a"), orderKey: "o", text: "edited" } },
    ]);
  });
});

describe("drag to a slot on mobile", () => {
  const slotDrop = (
    todos: ReadonlyArray<ScopedTodo>,
    activeKey: string,
    slot: number,
    depth: number,
  ) => planDropAt(outline(todos), todos, activeKey, slot, depth);
  const keyOfId = (id: string, env = environmentId) => `${env}|${id}`;

  it("reorders within the same level between the rows on either side of the slot", () => {
    const todos = [
      scoped("a", { orderKey: "c" }),
      scoped("b", { orderKey: "m" }),
      scoped("c", { orderKey: "x" }),
    ];

    const between = slotDrop(todos, keyOfId("c"), 1, 0);
    expect(between?.upsert?.parentId).toBeNull();
    const betweenKey = between?.upsert?.orderKey ?? "";
    expect(betweenKey > "c" && betweenKey < "m").toBe(true);

    const last = slotDrop(todos, keyOfId("a"), 3, 0);
    expect((last?.upsert?.orderKey ?? "") > "x").toBe(true);
  });

  it("indents a dragged row under the row above", () => {
    const todos = [scoped("a"), scoped("b")];

    expect(slotDrop(todos, keyOfId("b"), 1, 1)?.upsert?.parentId).toBe(TodoId.make("a"));
    expect(slotDrop(todos, keyOfId("a"), 2, 1)?.upsert?.parentId).toBe(TodoId.make("b"));
  });

  it("refuses a slot inside the dragged row's own subtree", () => {
    const todos = [scoped("p"), scoped("c", { parentId: TodoId.make("p") }), scoped("q")];

    expect(slotDrop(todos, keyOfId("p"), 1, 0)).toBeNull();
    // Right after its own subtree is the row's current place, so the drop changes nothing.
    expect(slotDrop(todos, keyOfId("p"), 2, 0)).toBeNull();
    expect(slotDrop(todos, keyOfId("p"), 3, 0)).not.toBeNull();
  });

  it("refuses drops that touch another environment", () => {
    const todos = [scoped("a"), scoped("x", {}, otherEnvironmentId)];

    expect(slotDrop(todos, keyOfId("a"), 1, 0)).toBeNull();
    expect(slotDrop(todos, keyOfId("a"), 2, 0)).toBeNull();
  });

  it("refuses drops that touch another day", () => {
    const todos = [scoped("a"), scoped("b", { day: "2026-12-05" })];
    const rows = [
      ...buildOutline(todos, { day, project: null, collapsed: new Set() }),
      ...buildOutline(todos, { day: "2026-12-05", project: null, collapsed: new Set() }),
    ];

    expect(planDropAt(rows, todos, keyOfId("a"), 1, 0)).toBeNull();
  });

  it("clamps the depth between top level and one below the row above", () => {
    const todos = [scoped("a"), scoped("b"), scoped("c")];

    expect(slotDrop(todos, keyOfId("c"), 1, 9)?.upsert?.parentId).toBe(TodoId.make("a"));
    expect(slotDrop(todos, keyOfId("c"), 1, -4)?.upsert?.parentId).toBeNull();
    expect(slotDrop(todos, keyOfId("c"), 0, 3)?.upsert?.parentId).toBeNull();
  });

  it("reports the deepest allowed level and no-op drops as null", () => {
    const todos = [scoped("a"), scoped("b")];
    const rows = outline(todos);

    expect(dropMaxDepth(rows, todos, keyOfId("b"), 1)).toBe(1);
    expect(dropMaxDepth(rows, todos, keyOfId("b"), 0)).toBe(0);
    expect(slotDrop(todos, keyOfId("b"), 2, 0)).toBeNull();
  });

  it("turns a vertical offset into the slot whose neighbours the dragged middle has passed", () => {
    const rows = outline([scoped("a"), scoped("b"), scoped("c")]);
    const heights = new Map(rows.map((row) => [row.key, 10]));

    expect(dropSlotAtOffset(rows, heights, keyOfId("a"), 12)).toBe(2);
    expect(dropSlotAtOffset(rows, heights, keyOfId("a"), -1)).toBe(0);
    expect(dropSlotAtOffset(rows, heights, keyOfId("a"), 25)).toBe(3);
  });
});

describe("inline mention split/merge and addChild", () => {
  const keyOfId = (id: string) => todoKey(environmentId, TodoId.make(id));
  const t1 = ThreadId.make("t-1");
  const t2 = ThreadId.make("t-2");
  const legacy = ThreadId.make("t-legacy");

  it("splits and merges inline mentions across rows while preserving legacy mentions", () => {
    const tok1 = encodeInlineTodoMention(t1);
    const tok2 = encodeInlineTodoMention(t2);
    const text = `First ${tok1} then ${tok2}`;
    const todos = [scoped("a", { text, mentionThreadIds: [t1, t2, legacy] })];
    const rows = outline(todos);
    const splitAt = `First ${tok1} `.length;

    const splitPlan = planOutlineCommand("split", keyOfId("a"), {
      rows,
      todos,
      newId: () => TodoId.make("b"),
      text,
      caret: splitAt,
      day,
    });
    expect(splitPlan.changes).toEqual([
      {
        environmentId,
        upsert: {
          id: TodoId.make("a"),
          text: `First ${tok1}`,
          mentionThreadIds: [t1, legacy],
        },
      },
      expect.objectContaining({
        environmentId,
        upsert: expect.objectContaining({
          id: TodoId.make("b"),
          text: `then ${tok2}`,
          mentionThreadIds: [t2],
        }),
      }),
    ]);

    const mergedTodos = [
      scoped("a", { text: `First ${tok1} `, mentionThreadIds: [t1, legacy], orderKey: "b" }),
      scoped("b", { text: `then ${tok2}`, mentionThreadIds: [t2], orderKey: "c" }),
    ];
    const mergePlan = planOutlineCommand("mergeUp", keyOfId("b"), {
      rows: outline(mergedTodos),
      todos: mergedTodos,
      newId: () => TodoId.make("unused"),
      text: `then ${tok2}`,
      caret: 0,
      day,
    });
    expect(mergePlan.changes[0]).toEqual({
      environmentId,
      upsert: {
        id: TodoId.make("a"),
        text: `First ${tok1} then ${tok2}`,
        mentionThreadIds: [t1, t2, legacy],
      },
    });
  });

  it("adds a child under a collapsed row, expands it, and focuses the new child", () => {
    const todos = [
      scoped("a", { text: "Parent", orderKey: "b" }),
      scoped("b", { parentId: TodoId.make("a"), text: "Old child", orderKey: "b" }),
    ];
    const rows = buildOutline(todos, { day, project: null, collapsed: new Set([keyOfId("a")]) });
    const plan = planAddChild(keyOfId("a"), {
      rows,
      todos,
      newId: () => TodoId.make("c"),
      text: "Parent updated",
      day,
    });
    expect(plan.collapsed).toEqual({ key: keyOfId("a"), value: false });
    expect(plan.focus).toEqual({ key: keyOfId("c"), caret: "start" });
    expect(plan.changes).toEqual([
      { environmentId, upsert: { id: TodoId.make("a"), text: "Parent updated" } },
      expect.objectContaining({
        environmentId,
        upsert: expect.objectContaining({
          id: TodoId.make("c"),
          parentId: TodoId.make("a"),
          text: "",
        }),
      }),
    ]);
  });
});

describe("Lody-style outline keyboard behavior", () => {
  it("turns an empty to-do into a plain note before creating another line", () => {
    const todos = [scoped("a", { text: "", orderKey: "b" })];
    const rows = outline(todos);
    const plan = planOutlineCommand("split", rows[0]!.key, commandOptions(rows, todos, "", 0));

    expect(plan.changes).toEqual([
      { environmentId, upsert: { id: TodoId.make("a"), isTodo: false } },
    ]);
    expect(plan.focus).toEqual({ key: rows[0]!.key, caret: "start" });
  });

  it("outdents an empty indented tail line instead of creating an empty child", () => {
    const parentId = TodoId.make("parent");
    const todos = [
      scoped("parent", { orderKey: "b" }),
      scoped("child", { parentId, orderKey: "n", text: "", isTodo: false }),
    ];
    const rows = outline(todos);
    const plan = planOutlineCommand("split", rows[1]!.key, commandOptions(rows, todos, "", 0));

    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0]).toMatchObject({
      environmentId,
      upsert: { id: TodoId.make("child"), parentId: null },
    });
    expect(plan.focus).toEqual({ key: rows[1]!.key, caret: "start" });
  });

  it("merges a row with children upward and rehangers its children under the previous row", () => {
    const childId = TodoId.make("child");
    const todos = [
      scoped("previous", { text: "before", orderKey: "b" }),
      scoped("current", { text: "now", orderKey: "n" }),
      scoped("child", { parentId: TodoId.make("current"), orderKey: "u" }),
    ];
    const rows = outline(todos);
    const plan = planOutlineCommand("mergeUp", rows[1]!.key, commandOptions(rows, todos, "now", 0));

    expect(plan.changes).toEqual([
      { environmentId, upsert: { id: TodoId.make("previous"), text: "beforenow" } },
      expect.objectContaining({
        environmentId,
        upsert: expect.objectContaining({ id: childId, parentId: TodoId.make("previous") }),
      }),
      { environmentId, deleteId: TodoId.make("current") },
    ]);
  });

  it("maps horizontal row-edge navigation and vertical edge navigation", () => {
    const base = { mod: false, shift: false, alt: false, caretAtStart: false, empty: false };
    expect(resolveOutlineKey({ ...base, key: "ArrowLeft", caretAtStart: true })).toBe(
      "focusPreviousEnd",
    );
    expect(resolveOutlineKey({ ...base, key: "ArrowRight", caretAtEnd: true })).toBe(
      "focusNextStart",
    );
    expect(resolveOutlineKey({ ...base, key: "ArrowUp" })).toBe("focusPrevious");
    expect(resolveOutlineKey({ ...base, key: "ArrowDown" })).toBe("focusNext");
  });
});

describe("plain-first todo creation", () => {
  it("keeps Enter on a plain line plain while Enter on a to-do inherits its task state", () => {
    const plainTodos = [scoped("plain", { text: "note", isTodo: false, orderKey: "b" })];
    const plainRows = outline(plainTodos);
    const plainPlan = planOutlineCommand(
      "split",
      plainRows[0]!.key,
      commandOptions(plainRows, plainTodos, "note", 4),
    );
    expect(plainPlan.changes.at(-1)).toMatchObject({
      upsert: { id: TodoId.make("new"), isTodo: false },
    });

    const taskTodos = [scoped("task", { text: "task", isTodo: true, orderKey: "b" })];
    const taskRows = outline(taskTodos);
    const taskPlan = planOutlineCommand(
      "split",
      taskRows[0]!.key,
      commandOptions(taskRows, taskTodos, "task", 4),
    );
    expect(taskPlan.changes.at(-1)).toMatchObject({
      upsert: { id: TodoId.make("new"), isTodo: true },
    });
  });

  it("creates menu-added children as plain lines", () => {
    const todos = [scoped("parent", { text: "parent", isTodo: true })];
    const rows = outline(todos);
    const plan = planAddChild(rows[0]!.key, {
      rows,
      todos,
      newId: () => TodoId.make("new"),
      text: "parent",
      day,
    });
    expect(plan.changes[0]).toMatchObject({
      upsert: { id: TodoId.make("new"), isTodo: false },
    });
  });

  it("predicts a newly created line as plain unless isTodo is explicitly true", () => {
    const entries = pendingFor(
      {
        environmentId,
        upsert: { id: TodoId.make("new"), text: "", parentId: null, day },
      },
      [],
      "2026-12-04T12:00:00.000Z",
    );
    expect(entries[0]?.[1]?.todo.isTodo).toBe(false);
  });
});
