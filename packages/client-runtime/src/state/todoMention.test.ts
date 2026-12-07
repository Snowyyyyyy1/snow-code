import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerThreadCandidate } from "../composerThreadItems.ts";
import {
  addTodoMention,
  encodeInlineTodoMention,
  findTodoMentionQuery,
  insertInlineTodoMention,
  matchTodoMentionThreads,
  parseTodoInlineSegments,
  removeInlineMentionAtEditorEdge,
  removeTodoMention,
  removeTodoMentionQuery,
  stripTodoInlineMentions,
  syncTodoMentionThreadIds,
  todoEditorLength,
  todoEditorOffsetToRawOffset,
  todoRawOffsetToEditorOffset,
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

describe("inline mention tokens", () => {
  const t1 = ThreadId.make("thread:project:1:a");
  const t2 = ThreadId.make("thread-b");

  it("inserts mid-sentence mentions, maps editor/raw offsets, and deletes atomically at chip edges", () => {
    const query = findTodoMentionQuery("先看 @re，再改", 6)!;
    const inserted = insertInlineTodoMention("先看 @re，再改", query, t1);
    expect(inserted.text).toBe(`先看 ${encodeInlineTodoMention(t1)}，再改`);
    expect(parseTodoInlineSegments(inserted.text, [t1, t2])).toEqual([
      { type: "text", text: "先看 " },
      { type: "mention", threadId: t1, legacy: false },
      { type: "text", text: "，再改" },
      { type: "mention", threadId: t2, legacy: true },
    ]);

    // Visual length: 3 ("先看 ") + 1 (chip) + 3 ("，再改") = 7.
    expect(todoEditorLength(inserted.text)).toBe(7);
    expect(todoRawOffsetToEditorOffset(inserted.text, inserted.caret)).toBe(4);
    expect(todoEditorOffsetToRawOffset(inserted.text, 4)).toBe(inserted.caret);
    expect(todoEditorOffsetToRawOffset(inserted.text, 3)).toBe(3);

    const backRemoved = removeInlineMentionAtEditorEdge(inserted.text, 4, "backward");
    expect(backRemoved).toEqual({ text: "先看 ，再改", caret: 3, removedThreadId: t1 });
    const fwdRemoved = removeInlineMentionAtEditorEdge(inserted.text, 3, "forward");
    expect(fwdRemoved).toEqual({ text: "先看 ，再改", caret: 3, removedThreadId: t1 });
  });

  it("syncs mentionThreadIds while preserving legacy mentions and renders clean plain text", () => {
    const token1 = encodeInlineTodoMention(t1);
    const token2 = encodeInlineTodoMention(t2);
    const legacy = ThreadId.make("legacy-thread");
    const prevText = `Check ${token1} and ${token2}`;
    const nextText = `Check ${token2}`;

    expect(syncTodoMentionThreadIds(nextText, prevText, [t1, t2, legacy])).toEqual([t2, legacy]);
    expect(stripTodoInlineMentions(prevText)).toBe("Check and");
    expect(
      stripTodoInlineMentions(prevText, (id) => (id === t1 ? "Release" : id === t2 ? "Bug" : null)),
    ).toBe("Check @Release and @Bug");
  });
});
