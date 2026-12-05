import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { botThreadTag, type ScheduledTask } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotMemoryReview from "./BotMemoryReview.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";
import * as BotRunGate from "./BotRunGate.ts";
import * as BotStore from "./BotStore.ts";

const withGate = <A, E>(
  body: Effect.Effect<
    A,
    E,
    ScheduledTaskService.ScheduledTaskRunGate | BotStore.BotStore | SqlClient.SqlClient
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-bot-review-" });
    return yield* body.pipe(
      Effect.provide(
        BotRunGate.layer.pipe(
          Layer.provideMerge(BotMemoryStore.layer),
          Layer.provideMerge(BotStore.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const at = (time: string) => `2026-12-05T${time}:00.000Z`;

/** One of the bot's threads with a message in it, written by the owner unless `payload` says. */
const ownerMessage = (
  threadTag: string,
  id: string,
  time: string,
  payload: Record<string, unknown> = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT OR IGNORE INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (
        'thread:review', 'project:any', 'Chat', 'codex', 'auto', 'default',
        ${at("00:00")}, ${at("00:00")}, NULL, NULL, ${JSON.stringify({ tags: [threadTag] })}
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (
        ${id}, 'thread:review', NULL, NULL, 'user', 0, ${at(time)}, ${at(time)},
        ${JSON.stringify({ text: id, createdBy: "user", ...payload })}
      )
    `;
  });

describe("BotMemoryReview run gate", () => {
  it.effect(
    "reviews once the owner wrote something new and paused, over the window since the last review",
    () =>
      withGate(
        Effect.gen(function* () {
          const gate = yield* ScheduledTaskService.ScheduledTaskRunGate;
          const bot = yield* (yield* BotStore.BotStore).create({ displayName: "Keeper" });
          const review = {
            id: BotMemoryReview.reviewTaskId(bot.id),
            botId: bot.id,
            prompt: BotMemoryReview.REVIEW_TASK_PROMPT,
          } as ScheduledTask;
          const tag = botThreadTag(bot.id);

          yield* TestClock.setTime(Date.parse(at("09:00")));
          assert.strictEqual(
            yield* gate.skipReason(review),
            "The owner has not written to this bot yet.",
          );

          // A task's own prompt is not the owner talking.
          yield* ownerMessage(tag, "m:task", "08:00", { scheduledTaskId: "scheduled-task:any" });
          yield* ownerMessage(tag, "m:owner-1", "08:55");
          assert.strictEqual(
            yield* gate.skipReason(review),
            "The owner is still talking; the review waits for a pause.",
          );

          yield* TestClock.setTime(Date.parse(at("09:10")));
          assert.isNull(yield* gate.skipReason(review));
          const first = yield* gate.prompt(review);
          assert.isTrue(first.startsWith(BotMemoryReview.REVIEW_TASK_PROMPT));
          assert.isTrue(
            first.endsWith(
              "Window: from 2026-12-04T09:10:00.000Z to 2026-12-05T09:10:00.000Z (UTC).",
            ),
          );
          yield* gate.runSucceeded(review);
          assert.strictEqual(
            yield* gate.skipReason(review),
            "The owner wrote nothing new since the last review.",
          );

          yield* ownerMessage(tag, "m:owner-2", "09:30");
          yield* TestClock.setTime(Date.parse(at("10:23")));
          assert.isNull(yield* gate.skipReason(review));
          assert.isTrue(
            (yield* gate.prompt(review)).endsWith(
              "Window: from 2026-12-05T09:10:00.000Z to 2026-12-05T10:23:00.000Z (UTC).",
            ),
          );
        }),
      ),
  );

  it.effect("leaves other tasks to run with their own prompt", () =>
    withGate(
      Effect.gen(function* () {
        const gate = yield* ScheduledTaskService.ScheduledTaskRunGate;
        const bot = yield* (yield* BotStore.BotStore).create({ displayName: "Keeper" });
        const other = {
          id: "scheduled-task:other",
          botId: bot.id,
          prompt: "Check the build.",
        } as ScheduledTask;
        assert.isNull(yield* gate.skipReason(other));
        assert.strictEqual(yield* gate.prompt(other), "Check the build.");
      }),
    ),
  );
});
