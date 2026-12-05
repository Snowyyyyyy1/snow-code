import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerThreadCandidate } from "../composerThreadItems.ts";
import {
  addTodoMention,
  findTodoMentionQuery,
  matchTodoMentionThreads,
  removeTodoMention,
  removeTodoMentionQuery,
} from "./todoMention.ts";

describe("findTodoMentionQuery", () => {
  it.each([
    ["@", 1, { start: 0, query: "" }],
    ["plan @re", 8, { start: 5, query: "re" }],
    ["plan　@re", 8, { start: 5, query: "re" }],
    ["plan ＠re", 8, { start: 5, query: "re" }],
    ["plan @re and more", 8, { start: 5, query: "re" }],
    ["mail a@b.c", 10, null],
    ["@one @tw", 8, { start: 5, query: "tw" }],
    ["@re", 2, { start: 0, query: "r" }],
  ])("finds the query in %j with the caret at %i", (text, caret, expected) => {
    expect(findTodoMentionQuery(text, caret)).toEqual(expected);
  });
});

describe("removeTodoMentionQuery", () => {
  it("takes the @query out and keeps the rest of the line", () => {
    const mention = findTodoMentionQuery("plan @re and more", 8)!;
    expect(removeTodoMentionQuery("plan @re and more", mention)).toEqual({
      text: "plan  and more",
      caret: 5,
    });
  });
});

describe("mention ids", () => {
  it("adds a thread once and removes it by id", () => {
    const added = addTodoMention(["t1"], "t2");
    expect(addTodoMention(added, "t2")).toEqual(["t1", "t2"]);
    expect(removeTodoMention(added, "t1")).toEqual(["t2"]);
  });
});

describe("matchTodoMentionThreads", () => {
  const environmentId = EnvironmentId.make("env-here");
  const shell = (id: string, title: string, overrides: Partial<ComposerThreadCandidate> = {}) =>
    ({
      environmentId,
      id: ThreadId.make(id),
      title,
      branch: null,
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      latestUserMessageAt: null,
      opens: null,
      archivedAt: null,
      lineage: {
        rootThreadId: ThreadId.make(id),
        parentThreadId: null,
        relationshipToParent: null,
      },
      ...overrides,
    }) as ComposerThreadCandidate;

  it("offers only this environment's threads that the line does not mention yet", () => {
    const matches = matchTodoMentionThreads({
      shells: [
        shell("plan", "Plan the release"),
        shell("mentioned", "Plan the rollout"),
        shell("elsewhere", "Plan the trip", { environmentId: EnvironmentId.make("env-other") }),
      ],
      environmentId,
      mentionThreadIds: [ThreadId.make("mentioned")],
      query: "plan",
      now: Date.parse("2026-10-02T00:00:00.000Z"),
    });
    expect(matches.map((item) => item.thread.threadId)).toEqual([ThreadId.make("plan")]);
  });
});
