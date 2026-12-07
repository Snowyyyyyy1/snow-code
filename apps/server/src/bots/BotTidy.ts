import {
  type Bot,
  botDispatchedTag,
  type BotId,
  botThreadTag,
  CommandId,
  type ScheduledTask,
  scheduledTaskThreadMode,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";

/** Sundays at 04:00 in the server's time zone. */
export const TIDY_TASK_CRON = "0 4 * * 0";
const TIDY_MAX_CHANGES_PER_RUN = 10;
const SCHEDULED_THREAD_ARCHIVE_AFTER = Duration.days(7);

/** Written by the bot's first tidy task, so a task the user deleted is not created again. */
export const TIDY_TASK_MARKER_FILE = "memory-tidy-task";
const TIDY_STATE_FILE = "memory-tidy.json";

const TIDY_TASK_STEPS = [
  "Weekly memory tidy. Tidy your own memory entries with the memory tools. Never change your persona or long-term rules.",
  "1. memory_list, then memory_read the entries you need.",
  "2. Merge duplicates into one entry and delete the others.",
  "3. Fix entries that are stale or that another entry contradicts. The newer fact wins; use recall when you cannot tell which is newer.",
  "4. Delete entries that no longer hold.",
  `5. Keep the index short: fewer than ${BotMemoryStore.MAX_MEMORY_ENTRIES_PER_BOT} entries, one short description each.`,
  `Make at most ${TIDY_MAX_CHANGES_PER_RUN} changes (writes plus deletes) in this run; leave the rest for next week.`,
];

export const TIDY_TASK_PROMPT = [
  ...TIDY_TASK_STEPS,
  "Change nothing that does not need it. If nothing needed changing, call bot_end_quietly. End with one line: what you changed, or that nothing needed changing.",
].join("\n");

/** Prompts earlier versions saved on tidy tasks; maintenance moves a task still holding one to the current prompt. */
export const LEGACY_TIDY_TASK_PROMPTS = [
  [
    ...TIDY_TASK_STEPS,
    "Change nothing that does not need it. End with one line: what you changed, or that nothing needed changing.",
  ].join("\n"),
];

/** The key the bot's tidy task is saved under, so it is created at most once per bot. */
export const tidyTaskCommandId = (botId: BotId) => CommandId.make(`bot-memory-tidy:${botId}`);

export const tidyTaskId = (botId: BotId) =>
  ScheduledTaskService.scheduledTaskIdForCommand(tidyTaskCommandId(botId));

const isTidyTask = (
  task: Pick<ScheduledTask, "id" | "botId">,
): task is { botId: BotId } & Pick<ScheduledTask, "id"> =>
  task.botId !== undefined && task.id === tidyTaskId(task.botId);

const TidyState = Schema.fromJsonString(Schema.Struct({ memoryFingerprint: Schema.String }));
const decodeTidyState = Schema.decodeUnknownOption(TidyState);
const encodeTidyState = Schema.encodeSync(TidyState);

/**
 * The tidy task's part of the run gate. It skips a bot's tidy occurrence when its memory is empty
 * or unchanged since its last tidy completed. Writes made by other threads while a tidy runs count
 * as tidied.
 */
export const makeRunGate = Effect.gen(function* () {
  const { botsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const memories = yield* BotMemoryStore.BotMemoryStore;
  const digest = yield* Digest.Digest;

  const statePath = (botId: BotId) => path.join(botsDir, botId, TIDY_STATE_FILE);
  const fingerprint = (botId: BotId) =>
    memories
      .list(botId)
      .pipe(
        Effect.flatMap((entries) =>
          entries.length === 0
            ? Effect.succeed(null)
            : digest
                .digest(Digest.sha256, new TextEncoder().encode(JSON.stringify(entries)))
                .pipe(Effect.map(Hex.encode)),
        ),
      );

  const skipReason: ScheduledTaskService.ScheduledTaskRunGate["Service"]["skipReason"] = Effect.fn(
    "BotTidy.skipReason",
  )(
    function* (task) {
      if (!isTidyTask(task)) return null;
      const current = yield* fingerprint(task.botId);
      if (current === null) return "The bot has no memories to tidy.";
      const stored = yield* fs.readFileString(statePath(task.botId)).pipe(
        Effect.map((text) => decodeTidyState(text)),
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeedNone,
        ),
      );
      return stored._tag === "Some" && stored.value.memoryFingerprint === current
        ? "No memory changed since the last tidy."
        : null;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("could not check a bot's memory tidy, running it", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  const runSucceeded: ScheduledTaskService.ScheduledTaskRunGate["Service"]["runSucceeded"] =
    Effect.fn("BotTidy.runSucceeded")(
      function* (task) {
        if (!isTidyTask(task)) return;
        const memoryFingerprint = (yield* fingerprint(task.botId)) ?? "";
        yield* writeFileStringAtomically({
          filePath: statePath(task.botId),
          contents: encodeTidyState({ memoryFingerprint }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("could not record a bot's memory tidy", { cause }),
      ),
    );

  return { skipReason, runSucceeded };
});

/**
 * Archives the bot's threads that its own new-thread tasks started, or whose first message its
 * main thread sent, after a week idle. Bot-opened threads a person wrote in, or with unfinished
 * work, are left alone. A thread whose task was deleted or changed mode is left alone.
 */
export const makeArchiveIdleScheduledThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  return Effect.fn("BotTidy.archiveIdleScheduledThreads")(function* (
    bot: Bot,
    tasks: ReadonlyArray<ScheduledTask>,
  ) {
    const oneOffTaskIds = new Set<string>(
      tasks
        .filter((task) => task.botId === bot.id && scheduledTaskThreadMode(task) === "new_thread")
        .map((task) => task.id),
    );
    if (oneOffTaskIds.size === 0 && bot.mainThreadId === null) return [];
    const cutoff = DateTime.formatIso(
      DateTime.subtractDuration(yield* DateTime.now, SCHEDULED_THREAD_ARCHIVE_AFTER),
    );
    const rows = yield* sql<{
      readonly threadId: string;
      readonly scheduledTaskId: string | null;
      readonly senderThreadId: string | null;
      readonly hasPersonMessage: number;
      readonly hasUnfinishedRun: number;
    }>`
      SELECT
        threads.thread_id AS "threadId",
        (
          SELECT json_extract(messages.payload_json, '$.scheduledTaskId')
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = threads.thread_id
          ORDER BY messages.created_at, messages.message_id
          LIMIT 1
        ) AS "scheduledTaskId",
        (
          SELECT json_extract(messages.payload_json, '$.senderThreadId')
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = threads.thread_id
          ORDER BY messages.created_at, messages.message_id
          LIMIT 1
        ) AS "senderThreadId",
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = threads.thread_id
            AND json_extract(messages.payload_json, '$.createdBy') = 'user'
            AND json_extract(messages.payload_json, '$.scheduledTaskId') IS NULL
        ) AS "hasPersonMessage",
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS runs
          WHERE runs.thread_id = threads.thread_id
            AND runs.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        ) AS "hasUnfinishedRun"
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.deleted_at IS NULL
        AND threads.archived_at IS NULL
        AND threads.updated_at < ${cutoff}
        AND EXISTS (
          SELECT 1 FROM json_each(threads.payload_json, '$.tags') AS tag
          WHERE tag.value IN (${botThreadTag(bot.id)}, ${botDispatchedTag(bot.id)})
        )
      ORDER BY threads.thread_id
    `.pipe(NodeSqliteClient.readOnly);
    const idle = rows
      .filter((row) => {
        if (row.threadId === bot.mainThreadId) return false;
        const scheduledThread =
          row.scheduledTaskId !== null && oneOffTaskIds.has(row.scheduledTaskId);
        const openedByMain = bot.mainThreadId !== null && row.senderThreadId === bot.mainThreadId;
        if (!scheduledThread && !openedByMain) return false;
        return !openedByMain || (row.hasPersonMessage === 0 && row.hasUnfinishedRun === 0);
      })
      .map((row) => ThreadId.make(row.threadId));
    // The command id is per thread, so a thread the user unarchives stays unarchived.
    const archived = yield* Effect.filter(idle, (threadId) =>
      threads
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`bot-archive-idle:${threadId}`),
          threadId,
        })
        .pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("could not archive a bot's idle scheduled thread", {
              threadId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        ),
    );
    return archived;
  });
});
