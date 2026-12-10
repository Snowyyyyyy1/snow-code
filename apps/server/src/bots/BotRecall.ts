import {
  botDispatchedTag,
  type BotId,
  botThreadTag,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  unaccentedMessageSearchText,
  plainSearchText,
  nonPlaceholderMessageCondition,
  shownMessageCondition,
} from "../orchestration-v2/messageSearchIndex.ts";

export class BotRecallError extends Schema.TaggedError<BotRecallError>()("BotRecallError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not read the bot's history.";
  }
}

/** Who wrote a message: the user, the bot, or an agent or the system writing in the user's place. */
export type RecallAuthor = "user" | "agent" | "system" | "assistant";

interface RecallThread {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly archived: boolean;
  readonly subagent: boolean;
}

export interface RecallHit extends RecallThread {
  readonly messageId: MessageId;
  readonly author: RecallAuthor;
  readonly at: string;
  readonly snippet: string;
}

export interface RecallThreadSummary extends RecallThread {
  readonly lastActivityAt: string;
  readonly messageCount: number;
  /** The latest message's author and opening words; absent when the thread has none. */
  readonly preview?: string;
}

export interface RecallMessage {
  readonly messageId: MessageId;
  readonly author: RecallAuthor;
  readonly at: string;
  readonly text: string;
}

export interface RecallWindow extends RecallThread {
  readonly messages: ReadonlyArray<RecallMessage>;
}

export interface RecallSearchInput {
  /** Omitted or blank: list the bot's threads by recent activity instead. */
  readonly query?: string | undefined;
  /** Inclusive ISO time in UTC. */
  readonly from?: string | undefined;
  /** Exclusive ISO time in UTC. */
  readonly until?: string | undefined;
  readonly limit: number;
}

export interface RecallThreadPageInput extends Omit<RecallSearchInput, "query"> {
  readonly threadId: ThreadId;
  /** Only messages older than this message of the thread, or than this ISO time. */
  readonly before?: { readonly messageId: MessageId } | { readonly at: string } | undefined;
}

export class BotRecall extends Context.Service<
  BotRecall,
  {
    /** Messages holding every word of the query, newest first, several per thread. */
    readonly search: (
      botId: BotId,
      input: RecallSearchInput & { readonly query: string },
    ) => Effect.Effect<ReadonlyArray<RecallHit>, BotRecallError>;
    readonly listThreads: (
      botId: BotId,
      input: RecallSearchInput,
    ) => Effect.Effect<ReadonlyArray<RecallThreadSummary>, BotRecallError>;
    /** Null when the message is not in one of the bot's threads. */
    readonly readAround: (
      botId: BotId,
      input: { readonly messageId: MessageId; readonly around: number },
    ) => Effect.Effect<RecallWindow | null, BotRecallError>;
    /**
     * A page of a thread's messages, newest first. Null when the thread is not one of the bot's,
     * or `before` names a message outside it.
     */
    readonly readThread: (
      botId: BotId,
      input: RecallThreadPageInput,
    ) => Effect.Effect<RecallWindow | null, BotRecallError>;
    /** When the owner last wrote in one of the bot's threads, or null if never. Task prompts do not count. */
    readonly latestOwnerMessageAt: (botId: BotId) => Effect.Effect<string | null, BotRecallError>;
  }
>()("t3/bots/BotRecall") {}

const SNIPPET_LENGTH = 240;
const PREVIEW_LENGTH = 120;
const RECALL_MESSAGE_TEXT_LIMIT = 4_000;

// What SQLite's lower() and the stored text's apostrophe folding do, so offsets stay the same.
const foldText = (text: string) =>
  text.replace(/[‘’]/g, "'").replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const encodeTokens = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const CJK_WORDS = new Intl.Segmenter("zh", { granularity: "word" });
const HAN_OR_KANA = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/**
 * Chinese and Japanese have no spaces, so a run is split into dictionary words. Single
 * characters the dictionary leaves next to each other are kept together as typed; a lone one,
 * mostly a particle such as 的 or 了, is dropped when the word has others.
 */
function cjkTokens(word: string): ReadonlyArray<string> {
  const parts: Array<{ text: string; single: boolean }> = [];
  let joining = false;
  for (const { segment, isWordLike } of CJK_WORDS.segment(word)) {
    if (!isWordLike) {
      joining = false;
      continue;
    }
    const single = Array.from(segment).length === 1 && HAN_OR_KANA.test(segment);
    const last = parts.at(-1);
    if (single && joining && last !== undefined) {
      last.text += segment;
      last.single = false;
    } else {
      parts.push({ text: segment, single });
    }
    joining = single;
  }
  const words = parts.filter((part) => !part.single).map((part) => part.text);
  return words.length > 0 ? words : [word];
}

/** The query's words, folded as `foldText` folds the stored text. */
function recallTokens(query: string): ReadonlyArray<string> {
  const words = foldText(query.normalize("NFC"))
    .split(/\s+/)
    .map((word) => word.replace(/^["“”]+|["“”]+$/g, ""))
    .filter((word) => word !== "");
  return [...new Set(words.flatMap((word) => (HAN_OR_KANA.test(word) ? cjkTokens(word) : word)))];
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** About SNIPPET_LENGTH characters, shared between the first place of each token. */
function snippetAround(text: string, tokens: ReadonlyArray<string>): string {
  const folded = foldText(text);
  const hits = tokens
    .map((token) => ({ at: folded.indexOf(token), length: token.length }))
    .filter((hit) => hit.at >= 0)
    .toSorted((left, right) => left.at - right.at);
  const share = Math.floor(SNIPPET_LENGTH / Math.max(1, hits.length));
  const lead = Math.floor(share / 3);
  const windows: Array<{ start: number; end: number }> = [];
  for (const hit of hits.length > 0 ? hits : [{ at: 0, length: 0 }]) {
    const start = Math.max(0, hit.at - lead);
    const end = Math.min(text.length, Math.max(hit.at + hit.length, start + share));
    const last = windows.at(-1);
    if (last !== undefined && start <= last.end) last.end = Math.max(last.end, end);
    else windows.push({ start, end });
  }
  const body = windows.map(({ start, end }) => collapse(text.slice(start, end))).join(" … ");
  return `${windows[0]!.start > 0 ? "…" : ""}${body}${windows.at(-1)!.end < text.length ? "…" : ""}`;
}

const truncate = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit)}…`;

interface ThreadRow {
  readonly threadId: string;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly relationship: string | null;
}

interface MessageRow {
  readonly messageId: string;
  readonly role: string;
  readonly createdBy: string | null;
  readonly at: string;
  readonly text: string | null;
}

const toThread = (row: ThreadRow): RecallThread => ({
  threadId: ThreadId.make(row.threadId),
  title: row.title,
  archived: row.archivedAt !== null,
  subagent: row.relationship === "subagent",
});

const toAuthor = (row: Pick<MessageRow, "role" | "createdBy">): RecallAuthor =>
  row.role === "assistant"
    ? "assistant"
    : row.createdBy === "agent" || row.createdBy === "system"
      ? row.createdBy
      : "user";

const toMessage = (row: MessageRow): RecallMessage => ({
  messageId: MessageId.make(row.messageId),
  author: toAuthor(row),
  at: row.at,
  text: truncate(plainSearchText(row.text ?? ""), RECALL_MESSAGE_TEXT_LIMIT),
});

export const layer = Layer.effect(
  BotRecall,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const failed = (cause: unknown) => new BotRecallError({ cause });

    // The bot's live threads, archived and subagent ones included. Scanning every thread's tags
    // is bounded by the thread count, as BotService.delete does; messages are then read through
    // the (thread_id, created_at) index, so other threads' history is never read.
    const botThreads = (botId: BotId) => sql`
      bot_threads AS (
        SELECT
          threads.thread_id,
          threads.title,
          threads.archived_at,
          threads.updated_at,
          json_extract(threads.payload_json, '$.lineage.relationshipToParent') AS relationship
        FROM orchestration_v2_projection_threads AS threads
        WHERE threads.deleted_at IS NULL
          AND json_valid(threads.payload_json)
          AND EXISTS (
            SELECT 1 FROM json_each(threads.payload_json, '$.tags') AS tag
            WHERE tag.value IN (${botThreadTag(botId)}, ${botDispatchedTag(botId)})
          )
      )
    `;
    const threadColumns = sql`
      bot_threads.thread_id AS "threadId",
      bot_threads.title AS title,
      bot_threads.archived_at AS "archivedAt",
      bot_threads.relationship AS relationship
    `;

    const messageColumns = sql`
      messages.message_id AS "messageId",
      messages.role AS role,
      json_extract(messages.payload_json, '$.createdBy') AS "createdBy",
      messages.created_at AS at,
      json_extract(messages.payload_json, '$.text') AS text
    `;
    // What the thread shows of the conversation, as thread search reads it.
    const shown = sql`
      messages.role IN ('user', 'assistant')
      AND messages.streaming = 0
      AND json_valid(messages.payload_json)
      AND ${nonPlaceholderMessageCondition(sql)}
      AND ${shownMessageCondition(sql)}
    `;
    const newestFirst = sql`ORDER BY messages.created_at DESC, messages.message_id DESC`;

    const timeRange = (column: string, input: Omit<RecallSearchInput, "limit">) =>
      sql.and([
        input.from === undefined ? "1 = 1" : sql`${sql.literal(column)} >= ${input.from}`,
        input.until === undefined ? "1 = 1" : sql`${sql.literal(column)} < ${input.until}`,
      ]);

    const search: BotRecall["Service"]["search"] = Effect.fn("BotRecall.search")(
      function* (botId, input) {
        const tokens = recallTokens(input.query);
        if (tokens.length === 0) return [];
        const rows = yield* sql<ThreadRow & MessageRow>`
          WITH ${botThreads(botId)}
          SELECT ${threadColumns}, ${messageColumns}
          FROM bot_threads
          -- CROSS JOIN keeps bot_threads outermost, so messages are read per thread through the
          -- (thread_id, created_at) index; a plain JOIN can be planned as a scan of every message.
          CROSS JOIN orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = bot_threads.thread_id
            AND ${shown}
            AND ${timeRange("messages.created_at", input)}
            AND NOT EXISTS (
              -- The text read once, not once per token.
              SELECT 1 FROM (SELECT ${unaccentedMessageSearchText(sql)} AS text) AS message,
                json_each(${encodeTokens(tokens)}) AS token
              WHERE message.text IS NULL OR instr(lower(message.text), token.value) = 0
            )
          ${newestFirst}
          LIMIT ${input.limit}
        `.pipe(NodeSqliteClient.readOnly, Effect.mapError(failed));
        return rows.map((row): RecallHit => ({
          ...toThread(row),
          messageId: MessageId.make(row.messageId),
          author: toAuthor(row),
          at: row.at,
          snippet: snippetAround(plainSearchText(row.text ?? ""), tokens),
        }));
      },
    );

    const listThreads: BotRecall["Service"]["listThreads"] = Effect.fn("BotRecall.listThreads")(
      function* (botId, input) {
        const rows = yield* sql<
          ThreadRow &
            Partial<MessageRow> & { readonly lastActivityAt: string; readonly messageCount: number }
        >`
          WITH ${botThreads(botId)},
          latest AS MATERIALIZED (
            SELECT bot_threads.*, (
              SELECT messages.rowid FROM orchestration_v2_projection_messages AS messages
              WHERE messages.thread_id = bot_threads.thread_id AND ${shown}
              ${newestFirst}
              LIMIT 1
            ) AS latest_rowid
            FROM bot_threads
          ),
          -- Counted after the limit, so only the listed threads' messages are read.
          page AS MATERIALIZED (
            SELECT
              latest.*,
              COALESCE(messages.created_at, latest.updated_at) AS last_activity_at,
              messages.role AS role,
              json_extract(messages.payload_json, '$.createdBy') AS created_by,
              json_extract(messages.payload_json, '$.text') AS text
            FROM latest
            LEFT JOIN orchestration_v2_projection_messages AS messages
              ON messages.rowid = latest.latest_rowid
            WHERE ${timeRange("COALESCE(messages.created_at, latest.updated_at)", input)}
            ORDER BY last_activity_at DESC, latest.thread_id DESC
            LIMIT ${input.limit}
          )
          SELECT
            ${threadColumns},
            bot_threads.last_activity_at AS "lastActivityAt",
            bot_threads.role AS role,
            bot_threads.created_by AS "createdBy",
            bot_threads.text AS text,
            (
              SELECT COUNT(*) FROM orchestration_v2_projection_messages AS messages
              WHERE messages.thread_id = bot_threads.thread_id AND ${shown}
            ) AS "messageCount"
          FROM page AS bot_threads
          ORDER BY bot_threads.last_activity_at DESC, bot_threads.thread_id DESC
        `.pipe(NodeSqliteClient.readOnly, Effect.mapError(failed));
        return rows.map((row): RecallThreadSummary => ({
          ...toThread(row),
          lastActivityAt: row.lastActivityAt,
          messageCount: row.messageCount,
          ...(row.role == null
            ? {}
            : {
                preview: `${toAuthor({ role: row.role, createdBy: row.createdBy ?? null })}: ${truncate(
                  collapse(plainSearchText(row.text ?? "")),
                  PREVIEW_LENGTH,
                )}`,
              }),
        }));
      },
    );

    const readAround: BotRecall["Service"]["readAround"] = Effect.fn("BotRecall.readAround")(
      function* (botId, { messageId, around }) {
        const [target] = yield* sql<
          ThreadRow & { readonly createdAt: string; readonly messageId: string }
        >`
          WITH ${botThreads(botId)}
          SELECT
            ${threadColumns},
            messages.created_at AS "createdAt",
            messages.message_id AS "messageId"
          FROM orchestration_v2_projection_messages AS messages
          JOIN bot_threads ON bot_threads.thread_id = messages.thread_id
          WHERE messages.message_id = ${messageId}
        `.pipe(NodeSqliteClient.readOnly);
        if (target === undefined) return null;
        const side = (direction: "before" | "after") => sql<MessageRow>`
          SELECT ${messageColumns}
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = ${target.threadId}
            AND ${shown}
            AND (messages.created_at, messages.message_id) ${sql.literal(
              direction === "before" ? "<" : ">",
            )} (${target.createdAt}, ${target.messageId})
          ORDER BY messages.created_at ${sql.literal(direction === "before" ? "DESC" : "ASC")},
            messages.message_id ${sql.literal(direction === "before" ? "DESC" : "ASC")}
          LIMIT ${around}
        `;
        const [before, self, after] = yield* Effect.all([
          side("before"),
          sql<MessageRow>`
            SELECT ${messageColumns}
            FROM orchestration_v2_projection_messages AS messages
            WHERE messages.message_id = ${target.messageId} AND ${shown}
          `,
          side("after"),
        ]).pipe(NodeSqliteClient.readOnly);
        return {
          ...toThread(target),
          messages: [...before.toReversed(), ...self, ...after].map(toMessage),
        };
      },
      Effect.mapError(failed),
    );

    const readThread: BotRecall["Service"]["readThread"] = Effect.fn("BotRecall.readThread")(
      function* (botId, input) {
        const [thread] = yield* sql<ThreadRow>`
          WITH ${botThreads(botId)}
          SELECT ${threadColumns} FROM bot_threads WHERE bot_threads.thread_id = ${input.threadId}
        `.pipe(NodeSqliteClient.readOnly);
        if (thread === undefined) return null;
        const before = input.before;
        let older = sql`1 = 1`;
        if (before !== undefined && "messageId" in before) {
          const [mark] = yield* sql<{ readonly createdAt: string }>`
            SELECT messages.created_at AS "createdAt"
            FROM orchestration_v2_projection_messages AS messages
            WHERE messages.message_id = ${before.messageId}
              AND messages.thread_id = ${input.threadId}
          `.pipe(NodeSqliteClient.readOnly);
          if (mark === undefined) return null;
          older = sql`(messages.created_at, messages.message_id) < (${mark.createdAt}, ${before.messageId})`;
        } else if (before !== undefined) {
          older = sql`messages.created_at < ${before.at}`;
        }
        const rows = yield* sql<MessageRow>`
          SELECT ${messageColumns}
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = ${input.threadId}
            AND ${shown}
            AND ${older}
            AND ${timeRange("messages.created_at", input)}
          ${newestFirst}
          LIMIT ${input.limit}
        `.pipe(NodeSqliteClient.readOnly);
        return { ...toThread(thread), messages: rows.map(toMessage) };
      },
      Effect.mapError(failed),
    );

    const latestOwnerMessageAt: BotRecall["Service"]["latestOwnerMessageAt"] = Effect.fn(
      "BotRecall.latestOwnerMessageAt",
    )(function* (botId) {
      const [row] = yield* sql<{ readonly at: string | null }>`
        WITH ${botThreads(botId)}
        SELECT max(messages.created_at) AS at
        FROM bot_threads
        CROSS JOIN orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = bot_threads.thread_id
          AND messages.role = 'user'
          AND ${shown}
          AND coalesce(json_extract(messages.payload_json, '$.createdBy'), 'user') NOT IN ('agent', 'system')
          AND json_extract(messages.payload_json, '$.scheduledTaskId') IS NULL
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(failed));
      return row?.at ?? null;
    });

    return {
      search,
      listThreads,
      readAround,
      readThread,
      latestOwnerMessageAt,
    } satisfies BotRecall["Service"];
  }),
);
