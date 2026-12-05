/**
 * `@` thread mentions in a to-do line: finding the open `@query` before the caret, and taking that
 * query out of the text once a thread is picked. Pure, so web and mobile follow the same rules.
 */

import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import {
  matchComposerThreadItems,
  type ComposerThreadCandidate,
  type ComposerThreadItem,
} from "../composerThreadItems.ts";

export interface TodoMentionQuery {
  /** Index of the `@` (or full-width `＠`) that opens the query. */
  readonly start: number;
  /** Text typed after the `@`, up to the caret. */
  readonly query: string;
}

// The `@` starts a word: at the line start or after whitespace, so an address like a@b.c is not one.
const MENTION_QUERY = /(^|\s)[@＠]([^\s@＠]*)$/u;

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
