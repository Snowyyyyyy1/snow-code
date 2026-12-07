import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type Bot,
  botDispatchedTag,
  BotId,
  botThreadTag,
  type OrchestrationV2ServerCommand,
  type ScheduledTask,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";
import * as BotRunGate from "./BotRunGate.ts";
import * as BotStore from "./BotStore.ts";
import * as BotTidy from "./BotTidy.ts";

const withGate = <A, E>(
  body: Effect.Effect<
    A,
    E,
    ScheduledTaskService.ScheduledTaskRunGate | BotStore.BotStore | BotMemoryStore.BotMemoryStore
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-bot-tidy-" });
    return yield* body.pipe(
      Effect.provide(
        BotRunGate.layer.pipe(
          Layer.provideMerge(BotMemoryStore.layer),
          Layer.provideMerge(BotStore.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          Layer.provide(SqlitePersistence.layerMemory),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const memory = (slug: string, body: string) => ({
  type: "project" as const,
  slug,
  name: `Fact ${slug}`,
  description: `About ${slug}`,
  body,
});

describe("BotTidy run gate", () => {
  it.effect("skips a bot's tidy while its memory is empty or unchanged since the last tidy", () =>
    withGate(
      Effect.gen(function* () {
        const gate = yield* ScheduledTaskService.ScheduledTaskRunGate;
        const memories = yield* BotMemoryStore.BotMemoryStore;
        const bot = yield* (yield* BotStore.BotStore).create({ displayName: "Scout" });
        const tidy = { id: BotTidy.tidyTaskId(bot.id), botId: bot.id } as ScheduledTask;
        const other = { id: ScheduledTaskId.make("scheduled-task:other"), botId: bot.id };

        assert.equal(yield* gate.skipReason(tidy), "The bot has no memories to tidy.");
        assert.isNull(yield* gate.skipReason(other as ScheduledTask));

        yield* memories.write(bot.id, memory("deploys", "Deploys run on Fridays."));
        assert.isNull(yield* gate.skipReason(tidy));
        yield* gate.runSucceeded(tidy);
        assert.equal(yield* gate.skipReason(tidy), "No memory changed since the last tidy.");

        yield* memories.write(bot.id, memory("deploys", "Deploys run on Thursdays."));
        assert.isNull(yield* gate.skipReason(tidy));
        // Only the tidy task's own success moves the mark.
        yield* gate.runSucceeded(other);
        assert.isNull(yield* gate.skipReason(tidy));
        yield* gate.runSucceeded(tidy);
        yield* memories.delete(bot.id, { type: "project", slug: "deploys" });
        assert.equal(yield* gate.skipReason(tidy), "The bot has no memories to tidy.");
      }),
    ),
  );
});

const BOT_ID = BotId.make("6f1c2a52-4c4e-4d8e-9a43-1b2f9d1c0a01");
const OTHER_BOT_ID = BotId.make("0e7f9c3d-2b1a-4f5e-8d6c-7a9b0c1d2e03");
const MAIN_THREAD = ThreadId.make("thread:main");

const task = (id: string, botId: BotId, threadMode: ScheduledTask["threadMode"]) =>
  ({ id: ScheduledTaskId.make(id), botId, threadId: null, threadMode }) as ScheduledTask;

const insertThread = (input: {
  readonly id: string;
  readonly botId: BotId;
  readonly dispatched?: boolean;
  readonly updatedAt: string;
  readonly firstMessageTask?: string;
  readonly firstMessageFromMain?: boolean;
  readonly laterMessageFromMain?: boolean;
  readonly personMessage?: boolean;
  readonly unfinishedRun?: boolean;
  readonly archived?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (
        ${input.id}, 'project:any', 'Thread', 'codex', 'auto', 'default',
        '2026-11-01T00:00:00.000Z', ${input.updatedAt},
        ${input.archived ? input.updatedAt : null}, NULL,
        ${JSON.stringify({
          tags: [input.dispatched ? botDispatchedTag(input.botId) : botThreadTag(input.botId)],
        })}
      )
    `;
    const message = (
      id: string,
      createdAt: string,
      fields: {
        readonly scheduledTaskId?: string | undefined;
        readonly fromMain?: boolean | undefined;
        readonly person?: boolean | undefined;
      },
    ) => sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (
        ${id}, ${input.id}, NULL, NULL, 'user', 0, ${createdAt}, ${createdAt},
        ${JSON.stringify({
          text: "Run the check.",
          createdBy: fields.person ? "user" : fields.fromMain ? "agent" : "user",
          ...(fields.fromMain ? { senderThreadId: MAIN_THREAD } : {}),
          ...(fields.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: fields.scheduledTaskId }),
        })}
      )
    `;
    yield* message(`${input.id}:first`, "2026-11-01T00:00:00.000Z", {
      scheduledTaskId: input.firstMessageTask,
      fromMain: input.firstMessageFromMain,
    });
    // A later message from the task or main thread never makes a thread one of its own.
    yield* message(`${input.id}:later`, "2026-11-02T00:00:00.000Z", {
      scheduledTaskId: "scheduled-task:one-off",
      fromMain: input.laterMessageFromMain,
    });
    if (input.personMessage) {
      yield* message(`${input.id}:person`, "2026-11-03T00:00:00.000Z", { person: true });
    }
    if (input.unfinishedRun) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${`${input.id}:run`}, ${input.id}, 1, 'codex', NULL, 'running',
          '2026-11-01T00:00:00.000Z', NULL,
          ${JSON.stringify({ userMessageId: `${input.id}:first` })}
        )
      `;
    }
  });

describe("BotTidy archive sweep", () => {
  it.effect("archives only the bot's own one-off scheduled threads idle for a week", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-10T00:00:00.000Z"));
      const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const old = "2026-12-01T00:00:00.000Z";
      const recent = "2026-12-08T00:00:00.000Z";
      yield* insertThread({
        id: "thread:idle",
        botId: BOT_ID,
        updatedAt: old,
        firstMessageTask: "scheduled-task:one-off",
      });
      yield* insertThread({
        id: "thread:recent",
        botId: BOT_ID,
        updatedAt: recent,
        firstMessageTask: "scheduled-task:one-off",
      });
      yield* insertThread({
        id: "thread:continue",
        botId: BOT_ID,
        updatedAt: old,
        firstMessageTask: "scheduled-task:continue",
      });
      yield* insertThread({ id: "thread:user", botId: BOT_ID, updatedAt: old });
      yield* insertThread({
        id: "thread:deleted-task",
        botId: BOT_ID,
        updatedAt: old,
        firstMessageTask: "scheduled-task:gone",
      });
      yield* insertThread({
        id: "thread:archived",
        botId: BOT_ID,
        updatedAt: old,
        firstMessageTask: "scheduled-task:one-off",
        archived: true,
      });
      yield* insertThread({
        id: MAIN_THREAD,
        botId: BOT_ID,
        updatedAt: old,
        firstMessageTask: "scheduled-task:one-off",
      });
      yield* insertThread({
        id: "thread:other-bot",
        botId: OTHER_BOT_ID,
        updatedAt: old,
        firstMessageTask: "scheduled-task:other-one-off",
      });
      yield* insertThread({
        id: "thread:opened",
        botId: BOT_ID,
        updatedAt: old,
        firstMessageFromMain: true,
      });
      yield* insertThread({
        id: "thread:opened-person",
        botId: BOT_ID,
        updatedAt: old,
        firstMessageFromMain: true,
        personMessage: true,
      });
      yield* insertThread({
        id: "thread:opened-running",
        botId: BOT_ID,
        updatedAt: old,
        firstMessageFromMain: true,
        unfinishedRun: true,
      });
      yield* insertThread({
        id: "thread:opened-later",
        botId: BOT_ID,
        updatedAt: old,
        laterMessageFromMain: true,
      });

      const archive = yield* BotTidy.makeArchiveIdleScheduledThreads.pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: (command) =>
              Ref.update(commands, (all) => [...all, command]).pipe(
                Effect.as({ storedEvents: [] } as never),
              ),
          }),
        ),
      );
      const archived = yield* archive({ id: BOT_ID, mainThreadId: MAIN_THREAD } as Bot, [
        task("scheduled-task:one-off", BOT_ID, "new_thread"),
        task("scheduled-task:continue", BOT_ID, "continue"),
        task("scheduled-task:other-one-off", OTHER_BOT_ID, "new_thread"),
      ]);

      assert.deepEqual(archived, [ThreadId.make("thread:idle"), ThreadId.make("thread:opened")]);
      assert.deepEqual(yield* Ref.get(commands), [
        {
          type: "thread.archive",
          commandId: "bot-archive-idle:thread:idle",
          threadId: "thread:idle",
        } as OrchestrationV2ServerCommand,
        {
          type: "thread.archive",
          commandId: "bot-archive-idle:thread:opened",
          threadId: "thread:opened",
        } as OrchestrationV2ServerCommand,
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("archives a main-opened idle thread even with no new-thread task", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-10T00:00:00.000Z"));
      yield* insertThread({
        id: "thread:opened-no-task",
        botId: BOT_ID,
        updatedAt: "2026-12-01T00:00:00.000Z",
        firstMessageFromMain: true,
      });
      yield* insertThread({
        id: "thread:dispatched-idle",
        botId: BOT_ID,
        dispatched: true,
        updatedAt: "2026-12-01T00:00:00.000Z",
        firstMessageFromMain: true,
      });
      const archive = yield* BotTidy.makeArchiveIdleScheduledThreads.pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: () => Effect.succeed({ storedEvents: [] } as never),
          }),
        ),
      );

      assert.deepEqual(yield* archive({ id: BOT_ID, mainThreadId: MAIN_THREAD } as Bot, []), [
        ThreadId.make("thread:dispatched-idle"),
        ThreadId.make("thread:opened-no-task"),
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
