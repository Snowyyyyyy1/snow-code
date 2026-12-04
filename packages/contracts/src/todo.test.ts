import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { applyTodosUpdate, flattenTodoTree, isInToday, type Todo, TodoId } from "./todo.ts";

const todo = (overrides: Omit<Partial<Todo>, "id"> & { readonly id: string }): Todo => ({
  parentId: null,
  orderKey: "n",
  text: overrides.id,
  notes: null,
  projectId: null,
  dueOn: null,
  remindAt: null,
  reminderFiredAt: null,
  completedAt: null,
  completedBy: null,
  threadId: null,
  autoComplete: true,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  ...overrides,
  id: TodoId.make(overrides.id),
});

describe("isInToday", () => {
  const shanghai = "Asia/Shanghai";
  const losAngeles = "America/Los_Angeles";
  // 2026-12-04 18:00 in Shanghai, 02:00 the same day in Los Angeles.
  const midday = "2026-12-04T10:00:00.000Z";
  // 2026-12-05 00:10 in Shanghai, still 2026-12-04 08:10 in Los Angeles.
  const pastShanghaiMidnight = "2026-12-04T16:10:00.000Z";

  it.each([
    { name: "overdue and open", now: midday, zone: shanghai, dueOn: "2026-12-03", expected: true },
    {
      name: "due today and open",
      now: midday,
      zone: shanghai,
      dueOn: "2026-12-04",
      expected: true,
    },
    { name: "due tomorrow", now: midday, zone: shanghai, dueOn: "2026-12-05", expected: false },
    { name: "no due date", now: midday, zone: shanghai, expected: false },
    {
      name: "completed today",
      now: midday,
      zone: shanghai,
      completedAt: "2026-12-04T01:00:00.000Z",
      expected: true,
    },
    {
      name: "completed yesterday though due today",
      now: midday,
      zone: shanghai,
      dueOn: "2026-12-04",
      completedAt: "2026-12-03T10:00:00.000Z",
      expected: false,
    },
    {
      name: "completed before Shanghai's midnight, read after it",
      now: pastShanghaiMidnight,
      zone: shanghai,
      completedAt: "2026-12-04T15:50:00.000Z",
      expected: false,
    },
    {
      name: "the same completion read in Los Angeles, where the day has not turned",
      now: pastShanghaiMidnight,
      zone: losAngeles,
      completedAt: "2026-12-04T15:50:00.000Z",
      expected: true,
    },
    {
      name: "due on Shanghai's new day",
      now: pastShanghaiMidnight,
      zone: shanghai,
      dueOn: "2026-12-05",
      expected: true,
    },
    {
      name: "due on that day, read in Los Angeles a day behind",
      now: pastShanghaiMidnight,
      zone: losAngeles,
      dueOn: "2026-12-05",
      expected: false,
    },
    {
      name: "thread working on a to-do due later",
      now: midday,
      zone: shanghai,
      dueOn: "2026-12-20",
      threadActive: true,
      expected: true,
    },
  ])("$name", ({ now, zone, dueOn, completedAt, threadActive, expected }) => {
    const item = todo({
      id: "a",
      dueOn: dueOn ?? null,
      completedAt: completedAt ?? null,
      completedBy: completedAt === undefined ? null : "user",
    });
    const zoned = DateTime.makeZonedUnsafe(now, { timeZone: zone });
    expect(isInToday(item, { now: zoned, threadActive: threadActive ?? false })).toBe(expected);
  });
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

  it("hides the children of a collapsed to-do", () => {
    expect(
      flattenTodoTree(todos, new Set([TodoId.make("root-1")])).map((row) => row.todo.id),
    ).toEqual(["root-1", "root-2", "orphan"]);
  });
});
