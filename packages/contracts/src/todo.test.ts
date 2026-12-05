import { describe, expect, it } from "@effect/vitest";
import { applyTodosUpdate, flattenTodoTree, type Todo, TodoId } from "./todo.ts";

const todo = (overrides: Omit<Partial<Todo>, "id"> & { readonly id: string }): Todo => ({
  parentId: null,
  orderKey: "n",
  text: overrides.id,
  notes: null,
  projectId: null,
  day: "2026-12-01",
  isTodo: true,
  remindAt: null,
  reminderFiredAt: null,
  completedAt: null,
  completedBy: null,
  threadId: null,
  mentionThreadIds: [],
  autoComplete: true,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  ...overrides,
  id: TodoId.make(overrides.id),
});

describe("applyTodosUpdate", () => {
  it("replaces the list on a snapshot and merges changes by id", () => {
    const first = applyTodosUpdate(undefined, {
      _tag: "snapshot",
      todos: [todo({ id: "a" }), todo({ id: "b" })],
    });
    const next = applyTodosUpdate(first, {
      _tag: "changed",
      todos: [todo({ id: "b", text: "renamed" }), todo({ id: "c" })],
      removed: [TodoId.make("a")],
    });
    expect(next.map((entry) => [entry.id, entry.text])).toEqual([
      ["b", "renamed"],
      ["c", "c"],
    ]);
  });
});

describe("flattenTodoTree", () => {
  const todos = [
    todo({ id: "child-2", parentId: TodoId.make("root-1"), orderKey: "u" }),
    todo({ id: "root-2", orderKey: "u" }),
    todo({ id: "child-1", parentId: TodoId.make("root-1"), orderKey: "n", completedAt: "x" }),
    todo({ id: "grandchild", parentId: TodoId.make("child-1"), orderKey: "n" }),
    todo({ id: "root-1", orderKey: "n" }),
    todo({ id: "orphan", parentId: TodoId.make("gone"), orderKey: "z" }),
  ];

  it("lists each to-do before its children, siblings in order, orphans at the top level", () => {
    expect(
      flattenTodoTree(todos).map((row) => [
        row.todo.id,
        row.depth,
        row.childCount,
        row.completedChildCount,
      ]),
    ).toEqual([
      ["root-1", 0, 2, 1],
      ["child-1", 1, 1, 0],
      ["grandchild", 2, 0, 0],
      ["child-2", 1, 0, 0],
      ["root-2", 0, 0, 0],
      ["orphan", 0, 0, 0],
    ]);
  });

  it("counts only to-do children toward a parent's progress", () => {
    const rows = flattenTodoTree([
      todo({ id: "parent" }),
      todo({ id: "done", parentId: TodoId.make("parent"), orderKey: "n", completedAt: "x" }),
      todo({ id: "open", parentId: TodoId.make("parent"), orderKey: "u" }),
      todo({ id: "note", parentId: TodoId.make("parent"), orderKey: "x", isTodo: false }),
    ]);
    expect(rows[0]).toMatchObject({ childCount: 3, todoChildCount: 2, completedChildCount: 1 });
  });

  it("hides the children of a collapsed to-do", () => {
    expect(
      flattenTodoTree(todos, new Set([TodoId.make("root-1")])).map((row) => row.todo.id),
    ).toEqual(["root-1", "root-2", "orphan"]);
  });
});
