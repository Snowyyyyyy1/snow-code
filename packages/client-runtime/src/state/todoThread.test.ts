import { ProviderInstanceId, RunId, type Todo, TodoId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { renderTodoPrompt, type TodoThreadShell, todoThreadState } from "./todoThread.ts";

const now = "2026-12-05T12:00:00.000Z";

const idle: TodoThreadShell = {
  latestRun: null,
  runtime: null,
  hasActionableProposedPlan: false,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  interactionMode: "default",
  settledOverride: null,
  snoozedUntil: null,
  lastVisitedAt: null,
};

const run = (status: "running" | "completed", completedAt: string | null) => ({
  runId: RunId.make("run-1"),
  status,
  requestedAt: "2026-12-05T11:00:00.000Z",
  startedAt: "2026-12-05T11:00:00.000Z",
  completedAt,
  assistantMessageId: null,
});

describe("todoThreadState", () => {
  it.each<[string, Partial<TodoThreadShell>, ReturnType<typeof todoThreadState>]>([
    ["a thread with nothing to show", {}, "idle"],
    [
      "a running turn",
      {
        latestRun: run("running", null),
        runtime: {
          status: "running",
          activeRunId: RunId.make("run-1"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: now,
        },
      },
      "working",
    ],
    ["an approval request", { hasPendingApprovals: true }, "needs-you"],
    ["a question for the user", { hasPendingUserInput: true }, "needs-you"],
    ["a snooze still running", { snoozedUntil: "2026-12-05T13:00:00.000Z" }, "snoozed"],
    ["a snooze that already woke", { snoozedUntil: "2026-12-05T11:00:00.000Z" }, "idle"],
    [
      "a finished run never opened",
      { latestRun: run("completed", "2026-12-05T11:30:00.000Z") },
      "unread",
    ],
    [
      "a finished run opened since",
      { latestRun: run("completed", "2026-12-05T11:30:00.000Z"), lastVisitedAt: now },
      "idle",
    ],
    [
      "a settled thread",
      { latestRun: run("completed", "2026-12-05T11:30:00.000Z"), settledOverride: "settled" },
      "done",
    ],
  ])("%s", (_name, patch, expected) => {
    expect(todoThreadState({ ...idle, ...patch }, { now })).toBe(expected);
  });
});

const todo = (
  id: string,
  parentId: string | null,
  orderKey: string,
  text: string,
  extra: Partial<Todo> = {},
): Todo => ({
  id: TodoId.make(id),
  parentId: parentId === null ? null : TodoId.make(parentId),
  orderKey,
  text,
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
  createdAt: now,
  updatedAt: now,
  ...extra,
});

const list = [
  todo("trip", null, "a", "Plan the trip"),
  todo("flights", "trip", "a", "Book flights", { notes: "Window seats.\n" }),
  todo("prices", "flights", "b", "Compare prices", { completedAt: now, completedBy: "user" }),
  todo("airline", "flights", "a", "Pick an airline"),
  todo("miles", "airline", "a", "Check miles"),
  todo("pack", null, "b", "Pack"),
];

describe("renderTodoPrompt", () => {
  it("renders the to-do, its notes, and its subtree as an ordered checklist", () => {
    expect(renderTodoPrompt(list, TodoId.make("flights"), { includeAncestors: false })).toBe(
      [
        "Book flights",
        "",
        "Window seats.",
        "",
        "- [ ] Pick an airline",
        "  - [ ] Check miles",
        "- [x] Compare prices",
      ].join("\n"),
    );
  });

  it("puts the ancestor chain first when asked", () => {
    expect(renderTodoPrompt(list, TodoId.make("miles"), { includeAncestors: true })).toBe(
      ["Plan the trip › Book flights › Pick an airline", "", "Check miles"].join("\n"),
    );
    expect(renderTodoPrompt(list, TodoId.make("pack"), { includeAncestors: true })).toBe("Pack");
  });
});
