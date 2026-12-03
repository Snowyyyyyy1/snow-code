import { type BotId, botThreadTag, MessageId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { messageSearchText } from "../orchestration-v2/messageSearchIndex.ts";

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
  }
>()("t3/bots/BotRecall") {}

const SNIPPET_BEFORE = 80;
const SNIPPET_AFTER = 160;
const RECALL_MESSAGE_TEXT_LIMIT = 4_000;

const escapeLike = (word: string) => word.replace(/[\\%_]/g, (char) => `\\${char}`);

const queryWords = (query: string) => query.split(/\s+/).filter((word) => word !== "");

function snippetAround(text: string, words: ReadonlyArray<string>): string {
  const folded = text.toLowerCase();
  const first = Math.min(
    ...words.map((word) => folded.indexOf(word.toLowerCase())).filter((index) => index >= 0),
  );
  const start = Number.isFinite(first) ? Math.max(0, first - SNIPPET_BEFORE) : 0;
  const end = Number.isFinite(first) ? first + SNIPPET_AFTER : SNIPPET_BEFORE + SNIPPET_AFTER;
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

const truncate = (text: string) =>
  text.length <= RECALL_MESSAGE_TEXT_LIMIT ? text : `${text.slice(0, RECALL_MESSAGE_TEXT_LIMIT)}…`;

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
          AND EXISTS (
            SELECT 1 FROM json_each(threads.payload_json, '$.tags') AS tag
            WHERE tag.value = ${botThreadTag(botId)}
          )
      )
    `;

    const messageColumns = sql`
      messages.message_id AS "messageId",
      messages.role AS role,
      json_extract(messages.payload_json, '$.createdBy') AS "createdBy",
      messages.created_at AS at,
      ${messageSearchText(sql)} AS text
    `;
    const conversational = sql`messages.role IN ('user', 'assistant') AND messages.streaming = 0`;

    const timeRange = (column: string, input: RecallSearchInput) =>
      sql.and([
        input.from === undefined ? "1 = 1" : sql`${sql.literal(column)} >= ${input.from}`,
        input.until === undefined ? "1 = 1" : sql`${sql.literal(column)} < ${input.until}`,
      ]);

    const search: BotRecall["Service"]["search"] = Effect.fn("BotRecall.search")(
      function* (botId, input) {
        const words = queryWords(input.query);
        const rows = yield* sql<ThreadRow & MessageRow>`
          WITH ${botThreads(botId)}
          SELECT
            bot_threads.thread_id AS "threadId",
            bot_threads.title AS title,
            bot_threads.archived_at AS "archivedAt",
            bot_threads.relationship AS relationship,
            ${messageColumns}
          FROM bot_threads
          -- CROSS JOIN keeps bot_threads outermost, so messages are read per thread through the
          -- (thread_id, created_at) index; a plain JOIN can be planned as a scan of every message.
          CROSS JOIN orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = bot_threads.thread_id
            AND ${conversational}
            AND ${timeRange("messages.created_at", input)}
            AND ${sql.and(
              words.map(
                (word) =>
                  sql`${messageSearchText(sql)} LIKE ${`%${escapeLike(word)}%`} ESCAPE '\\'`,
              ),
            )}
          ORDER BY messages.created_at DESC, messages.message_id DESC
          LIMIT ${input.limit}
        `.pipe(NodeSqliteClient.readOnly, Effect.mapError(failed));
        return rows.map((row): RecallHit => ({
          ...toThread(row),
          messageId: MessageId.make(row.messageId),
          author: toAuthor(row),
          at: row.at,
          snippet: snippetAround(row.text ?? "", words),
        }));
      },
    );

    const listThreads: BotRecall["Service"]["listThreads"] = Effect.fn("BotRecall.listThreads")(
      function* (botId, input) {
        const rows = yield* sql<ThreadRow & { readonly lastActivityAt: string }>`
          WITH ${botThreads(botId)},
          activity AS (
            SELECT
              bot_threads.*,
              COALESCE(
                (
                  SELECT MAX(messages.created_at)
                  FROM orchestration_v2_projection_messages AS messages
                  WHERE messages.thread_id = bot_threads.thread_id
                ),
                bot_threads.updated_at
              ) AS last_activity_at
            FROM bot_threads
          )
          SELECT
            thread_id AS "threadId",
            title,
            archived_at AS "archivedAt",
            relationship,
            last_activity_at AS "lastActivityAt"
          FROM activity
          WHERE ${timeRange("last_activity_at", input)}
          ORDER BY last_activity_at DESC, thread_id DESC
          LIMIT ${input.limit}
        `.pipe(NodeSqliteClient.readOnly, Effect.mapError(failed));
        return rows.map((row): RecallThreadSummary => ({
          ...toThread(row),
          lastActivityAt: row.lastActivityAt,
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
            bot_threads.thread_id AS "threadId",
            bot_threads.title AS title,
            bot_threads.archived_at AS "archivedAt",
            bot_threads.relationship AS relationship,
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
            AND ${conversational}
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
            WHERE messages.message_id = ${target.messageId}
          `,
          side("after"),
        ]).pipe(NodeSqliteClient.readOnly);
        return {
          ...toThread(target),
          messages: [...before.toReversed(), ...self, ...after].map((row): RecallMessage => ({
            messageId: MessageId.make(row.messageId),
            author: toAuthor(row),
            at: row.at,
            text: truncate(row.text ?? ""),
          })),
        };
      },
      Effect.mapError(failed),
    );

    return { search, listThreads, readAround } satisfies BotRecall["Service"];
  }),
);
