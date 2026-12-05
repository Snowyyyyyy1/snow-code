import { EnvironmentId, type Todo, TodoId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  createTodoReminderTracker,
  dayFromPreset,
  remindAtFromPreset,
  upcomingReminders,
} from "./todoReminders.ts";
import type { ScopedTodo } from "./todos.ts";

const home = EnvironmentId.make("home");
const scoped = (id: string, patch: Partial<Todo> = {}): ScopedTodo => ({
  environmentId: home,
  todo: {
    id: TodoId.make(id),
    parentId: null,
    orderKey: "a",
    text: id,
    notes: null,
    projectId: null,
    day: "2026-12-04",
    isTodo: true,
    remindAt: "2026-12-05T10:00:00.000Z",
    reminderFiredAt: null,
    completedAt: null,
    completedBy: null,
    threadId: null,
    mentionThreadIds: [],
    autoComplete: true,
    createdAt: "2026-12-05T08:00:00.000Z",
    updatedAt: "2026-12-05T08:00:00.000Z",
    ...patch,
  },
});
const firedAt = { reminderFiredAt: "2026-12-05T10:00:01.000Z" };

describe("createTodoReminderTracker", () => {
  it("reports only reminders that fire while it watches", () => {
    const tracker = createTodoReminderTracker();
    expect(tracker.observe([scoped("old", firedAt), scoped("call")])).toEqual([]);
    expect(
      tracker.observe([scoped("old", firedAt), scoped("call", firedAt)]).map((t) => t.todo.id),
    ).toEqual(["call"]);
    expect(tracker.observe([scoped("old", firedAt), scoped("call", firedAt)])).toEqual([]);
  });

  it("stays quiet for to-dos it first sees already fired, or that are done", () => {
    const tracker = createTodoReminderTracker();
    tracker.observe([scoped("done")]);
    expect(tracker.observe([scoped("late", firedAt)])).toEqual([]);
    expect(
      tracker.observe([scoped("done", { ...firedAt, completedAt: "2026-12-05T09:00:00.000Z" })]),
    ).toEqual([]);
  });

  it("keeps what an environment still loading had shown", () => {
    const tracker = createTodoReminderTracker();
    tracker.observe([scoped("call")]);
    tracker.observe([]);
    expect(tracker.observe([scoped("call", firedAt)]).map((t) => t.todo.id)).toEqual(["call"]);
  });
});

describe("upcomingReminders", () => {
  it("keeps future, unfired reminders of open to-dos", () => {
    const now = "2026-12-05T09:00:00.000Z";
    const ids = upcomingReminders(
      [
        scoped("future"),
        scoped("past", { remindAt: "2026-12-05T08:00:00.000Z" }),
        scoped("fired", firedAt),
        scoped("done", { completedAt: now }),
        scoped("none", { remindAt: null }),
      ],
      now,
    ).map((t) => t.todo.id);
    expect(ids).toEqual(["future"]);
  });
});

describe("presets", () => {
  // Friday 2026-12-04, 23:30 in Shanghai (UTC+8).
  const now = DateTime.makeZonedUnsafe("2026-12-04T15:30:00.000Z", { timeZone: "Asia/Shanghai" });

  it("names local days, with next week on the coming Monday", () => {
    expect(dayFromPreset("today", now)).toBe("2026-12-04");
    expect(dayFromPreset("tomorrow", now)).toBe("2026-12-05");
    expect(dayFromPreset("next-week", now)).toBe("2026-12-07");
  });

  it("names local times as UTC instants", () => {
    expect(remindAtFromPreset("in-1-hour", now)).toBe("2026-12-04T16:30:00.000Z");
    expect(remindAtFromPreset("this-evening", now)).toBe("2026-12-04T10:00:00.000Z");
    expect(remindAtFromPreset("tomorrow-morning", now)).toBe("2026-12-05T01:00:00.000Z");
  });
});
