/**
 * `@` thread mentions in a to-do line: finding the open `@query` before the caret, inserting or
 * removing inline mention tokens, and mapping between raw string offsets and visual editor offsets
 * where each inline mention chip occupies one atomic step. Pure, so web and mobile follow the same
 * rules.
 */

import {
  encodeInlineTodoMention,
  parseTodoInlineSegments,
  removeInlineTodoMention,
  stripTodoInlineMentions,
  syncTodoMentionThreadIds,
  type EnvironmentId,
  type ThreadId,
  type TodoInlineSegment,
} from "@t3tools/contracts";

import {
  matchComposerThreadItems,
  type ComposerThreadCandidate,
  type ComposerThreadItem,
} from "../composerThreadItems.ts";

export {
  encodeInlineTodoMention,
  parseTodoInlineSegments,
  removeInlineTodoMention,
  stripTodoInlineMentions,
  syncTodoMentionThreadIds,
  type TodoInlineSegment,
};

export interface TodoMentionQuery {
  /** Raw string index of the `@` (or full-width `＠`) that opens the query. */
  readonly start: number;
  /** Text typed after the `@`, up to the caret. */
  readonly query: string;
}

// The `@` starts a word: at the line start, after whitespace, or right after an inline mention chip.
const MENTION_QUERY = /(^|\s|\u2063)[@＠]([^\s@＠\u2063]*)$/u;

export function findTodoMentionQuery(text: string, caret: number): TodoMentionQuery | null {
  const before = text.slice(0, caret);
  const match = MENTION_QUERY.exec(before);
  if (match === null) return null;
  return { start: match.index + match[1]!.length, query: match[2]! };
}

/** The text and caret after the open `@query` is taken out; the caret moves to where the `@` was. */
export function removeTodoMentionQuery(
  text: string,
  mention: TodoMentionQuery,
): { readonly text: string; readonly caret: number } {
  const end = mention.start + 1 + mention.query.length;
  return { text: text.slice(0, mention.start) + text.slice(end), caret: mention.start };
}

/** Replaces the open `@query` in place with an inline mention token, leaving the caret right after it. */
export function insertInlineTodoMention(
  text: string,
  mention: TodoMentionQuery,
  threadId: ThreadId,
): { readonly text: string; readonly caret: number } {
  const end = mention.start + 1 + mention.query.length;
  const token = encodeInlineTodoMention(threadId);
  return {
    text: text.slice(0, mention.start) + token + text.slice(end),
    caret: mention.start + token.length,
  };
}

/** Visual length of `text` in editor units where each inline mention token counts as 1 unit. */
export function todoEditorLength(text: string): number {
  let length = 0;
  for (const segment of parseTodoInlineSegments(text)) {
    length += segment.type === "text" ? segment.text.length : 1;
  }
  return length;
}

/** Converts an editor unit offset (each chip = 1) into a raw character index in `text`. */
export function todoEditorOffsetToRawOffset(text: string, editorOffset: number): number {
  const target = Math.max(0, editorOffset);
  let editorCursor = 0;
  let rawCursor = 0;
  for (const segment of parseTodoInlineSegments(text)) {
    if (segment.type === "text") {
      const nextEditor = editorCursor + segment.text.length;
      if (target <= nextEditor) {
        return rawCursor + (target - editorCursor);
      }
      editorCursor = nextEditor;
      rawCursor += segment.text.length;
    } else {
      const tokenLen = encodeInlineTodoMention(segment.threadId).length;
      if (target <= editorCursor) return rawCursor;
      editorCursor += 1;
      rawCursor += tokenLen;
      if (target === editorCursor) return rawCursor;
    }
  }
  return text.length;
}

/** Converts a raw character index in `text` into an editor unit offset (each chip = 1). */
export function todoRawOffsetToEditorOffset(text: string, rawOffset: number): number {
  const target = Math.max(0, Math.min(rawOffset, text.length));
  let editorCursor = 0;
  let rawCursor = 0;
  for (const segment of parseTodoInlineSegments(text)) {
    if (segment.type === "text") {
      const nextRaw = rawCursor + segment.text.length;
      if (target <= nextRaw) {
        return editorCursor + (target - rawCursor);
      }
      editorCursor += segment.text.length;
      rawCursor = nextRaw;
    } else {
      const tokenLen = encodeInlineTodoMention(segment.threadId).length;
      if (target <= rawCursor) return editorCursor;
      rawCursor += tokenLen;
      editorCursor += 1;
      if (target <= rawCursor) return editorCursor;
    }
  }
  return editorCursor;
}

/**
 * When the caret sits immediately after (backward / Backspace) or immediately before (forward /
 * Delete) an inline mention chip, removes that single token and returns the updated text and raw
 * caret offset. Returns null if the adjacent unit is ordinary text or an edge.
 */
export function removeInlineMentionAtEditorEdge(
  text: string,
  editorOffset: number,
  direction: "backward" | "forward",
): { readonly text: string; readonly caret: number; readonly removedThreadId: ThreadId } | null {
  let editorCursor = 0;
  let rawCursor = 0;
  for (const segment of parseTodoInlineSegments(text)) {
    if (segment.type === "text") {
      editorCursor += segment.text.length;
      rawCursor += segment.text.length;
      continue;
    }
    const tokenLen = encodeInlineTodoMention(segment.threadId).length;
    if (direction === "backward" && editorOffset === editorCursor + 1) {
      return {
        text: text.slice(0, rawCursor) + text.slice(rawCursor + tokenLen),
        caret: rawCursor,
        removedThreadId: segment.threadId,
      };
    }
    if (direction === "forward" && editorOffset === editorCursor) {
      return {
        text: text.slice(0, rawCursor) + text.slice(rawCursor + tokenLen),
        caret: rawCursor,
        removedThreadId: segment.threadId,
      };
    }
    editorCursor += 1;
    rawCursor += tokenLen;
  }
  return null;
}

/** Adds a thread once; a thread already mentioned keeps its place. */
export function addTodoMention<Id extends string>(
  mentionThreadIds: ReadonlyArray<Id>,
  threadId: Id,
): ReadonlyArray<Id> {
  return mentionThreadIds.includes(threadId) ? mentionThreadIds : [...mentionThreadIds, threadId];
}

export function removeTodoMention<Id extends string>(
  mentionThreadIds: ReadonlyArray<Id>,
  threadId: Id,
): ReadonlyArray<Id> {
  return mentionThreadIds.filter((id) => id !== threadId);
}

/**
 * Threads a `@query` can mention: the composer's thread search, limited to the to-do's own
 * environment and without the threads the line already mentions.
 */
export function matchTodoMentionThreads(input: {
  readonly shells: ReadonlyArray<ComposerThreadCandidate>;
  readonly environmentId: EnvironmentId;
  readonly mentionThreadIds: ReadonlyArray<ThreadId>;
  readonly query: string;
  /** Recency is measured against this time, in epoch milliseconds. */
  readonly now: number;
}): ReadonlyArray<ComposerThreadItem> {
  return matchComposerThreadItems({
    shells: input.shells,
    environmentId: input.environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: input.query,
    now: input.now,
  }).filter((item) => !input.mentionThreadIds.includes(item.thread.threadId));
}
