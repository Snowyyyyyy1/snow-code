import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { BotId, botThreadTag, MessageId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BotRecall from "./BotRecall.ts";

const SCOUT = BotId.make("6f1c2a52-4c4e-4d8e-9a43-1b2f9d1c0a01");
const RANGER = BotId.make("0e7f9c3d-2b1a-4f5e-8d6c-7a9b0c1d2e03");

const insertThread = (input: {
  readonly id: string;
  readonly title?: string;
  readonly tags: ReadonlyArray<string>;
  readonly archived?: boolean;
  readonly deleted?: boolean;
  readonly subagent?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-10-01T00:00:00.000Z";
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (
        ${input.id}, 'project:any', ${input.title ?? input.id}, 'codex', 'auto', 'default',
        ${at}, ${at}, ${input.archived ? at : null}, ${input.deleted ? at : null},
        ${JSON.stringify({
          tags: input.tags,
          ...(input.subagent ? { lineage: { relationshipToParent: "subagent" } } : {}),
        })}
      )
    `;
  });

const insertMessage = (input: {
  readonly id: string;
  readonly threadId: string;
  readonly at: string;
  readonly text: string;
  readonly role?: "user" | "assistant";
  readonly createdBy?: "user" | "agent";
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (
        ${input.id}, ${input.threadId}, NULL, NULL, ${input.role ?? "user"}, 0,
        ${input.at}, ${input.at},
        ${JSON.stringify({ text: input.text, createdBy: input.createdBy ?? "user" })}
      )
    `;
  });

const day = (date: string, hour = 0) => `2026-${date}T${String(hour).padStart(2, "0")}:00:00.000Z`;

/** Scout's main, archived and subagent threads, a deleted one, and Ranger's and a plain thread. */
const seed = Effect.gen(function* () {
  yield* insertThread({ id: "thread:main", title: "主线程", tags: [botThreadTag(SCOUT)] });
  yield* insertThread({
    id: "thread:archived",
    title: "Old plan",
    tags: ["pinned", botThreadTag(SCOUT)],
    archived: true,
  });
  yield* insertThread({ id: "thread:child", tags: [botThreadTag(SCOUT)], subagent: true });
  yield* insertThread({ id: "thread:deleted", tags: [botThreadTag(SCOUT)], deleted: true });
  yield* insertThread({ id: "thread:ranger", tags: [botThreadTag(RANGER)] });
  yield* insertThread({ id: "thread:plain", tags: [] });

  yield* insertMessage({
    id: "m:old-decision",
    threadId: "thread:main",
    at: day("11-01"),
    text: "我们决定部署方案用蓝绿发布。",
  });
  yield* insertMessage({
    id: "m:reply",
    threadId: "thread:main",
    at: day("11-01", 1),
    text: "好的，记下了。",
    role: "assistant",
  });
  yield* insertMessage({
    id: "m:new-decision",
    threadId: "thread:main",
    at: day("11-20"),
    text: "改主意了：部署方案改成滚动发布。",
  });
  yield* insertMessage({
    id: "m:archived",
    threadId: "thread:archived",
    at: day("10-15"),
    text: "旧的部署方案草稿",
    role: "assistant",
  });
  yield* insertMessage({
    id: "m:child",
    threadId: "thread:child",
    at: day("11-10"),
    text: "子任务汇报：部署方案已验证",
    createdBy: "agent",
  });
  yield* insertMessage({
    id: "m:deleted",
    threadId: "thread:deleted",
    at: day("11-25"),
    text: "已删除线程里的部署方案",
  });
  yield* insertMessage({
    id: "m:ranger",
    threadId: "thread:ranger",
    at: day("11-26"),
    text: "Ranger 的部署方案",
  });
  yield* insertMessage({
    id: "m:plain",
    threadId: "thread:plain",
    at: day("11-27"),
    text: "无关线程的部署方案",
  });
});

const withRecall = <A, E>(
  body: (recall: BotRecall.BotRecall["Service"]) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    yield* seed;
    return yield* body(yield* BotRecall.BotRecall);
  }).pipe(
    Effect.provide(
      BotRecall.layer.pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

const base = { limit: 10 };

describe("BotRecall", () => {
  it.effect(
    "finds a Chinese phrase in every thread of the bot, newest first, several per thread",
    () =>
      withRecall((recall) =>
        Effect.gen(function* () {
          const hits = yield* recall.search(SCOUT, { ...base, query: "部署方案" });
          assert.deepEqual(
            hits.map((hit) => [hit.messageId, hit.threadId, hit.author]),
            [
              ["m:new-decision", "thread:main", "user"],
              ["m:child", "thread:child", "agent"],
              ["m:old-decision", "thread:main", "user"],
              ["m:archived", "thread:archived", "assistant"],
            ],
          );
          const [newest] = hits;
          assert.deepInclude(newest, {
            title: "主线程",
            at: day("11-20"),
            archived: false,
            subagent: false,
            snippet: "改主意了：部署方案改成滚动发布。",
          });
          assert.deepInclude(hits[1], { subagent: true });
          assert.deepInclude(hits[3], { archived: true, title: "Old plan" });
        }),
      ),
  );

  it.effect("needs every word, filters by date and stops at the limit", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        const both = yield* recall.search(SCOUT, { ...base, query: "部署方案 蓝绿" });
        assert.deepEqual(
          both.map((hit) => hit.messageId),
          ["m:old-decision"],
        );
        const november = yield* recall.search(SCOUT, {
          ...base,
          query: "部署方案",
          from: day("11-01"),
          until: day("11-11"),
        });
        assert.deepEqual(
          november.map((hit) => hit.messageId),
          ["m:child", "m:old-decision"],
        );
        const one = yield* recall.search(SCOUT, { query: "部署方案", limit: 1 });
        assert.deepEqual(
          one.map((hit) => hit.messageId),
          ["m:new-decision"],
        );
      }),
    ),
  );

  it.effect("treats LIKE wildcards in the query as plain text", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        yield* insertMessage({
          id: "m:percent",
          threadId: "thread:main",
          at: day("11-21"),
          text: "CPU at 100% on build_server",
        });
        const percent = yield* recall.search(SCOUT, { ...base, query: "100%" });
        assert.deepEqual(
          percent.map((hit) => hit.messageId),
          ["m:percent"],
        );
        assert.deepEqual(yield* recall.search(SCOUT, { ...base, query: "%" }), percent);
        assert.deepEqual(
          (yield* recall.search(SCOUT, { ...base, query: "build_server" })).map(
            (hit) => hit.messageId,
          ),
          ["m:percent"],
        );
        assert.deepEqual(yield* recall.search(SCOUT, { ...base, query: "build%server" }), []);
        assert.deepEqual(yield* recall.search(SCOUT, { ...base, query: "_" }), percent);
        assert.deepEqual(yield* recall.search(SCOUT, { ...base, query: "\\" }), []);
      }),
    ),
  );

  it.effect("never shows another bot's threads, plain threads or deleted threads", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        const scout = yield* recall.search(SCOUT, { ...base, query: "部署方案" });
        for (const hidden of ["m:deleted", "m:ranger", "m:plain"]) {
          assert.notInclude(
            scout.map((hit) => hit.messageId),
            hidden,
          );
        }
        assert.deepEqual(
          (yield* recall.search(RANGER, { ...base, query: "部署方案" })).map(
            (hit) => hit.messageId,
          ),
          ["m:ranger"],
        );
        assert.isNull(
          yield* recall.readAround(SCOUT, { messageId: MessageId.make("m:deleted"), around: 2 }),
        );
        assert.isNull(
          yield* recall.readAround(SCOUT, { messageId: MessageId.make("m:ranger"), around: 2 }),
        );
      }),
    ),
  );

  it.effect("lists the bot's threads by latest message when there is no query", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        const threads = yield* recall.listThreads(SCOUT, base);
        assert.deepEqual(
          threads.map((thread) => [thread.threadId, thread.lastActivityAt]),
          [
            ["thread:main", day("11-20")],
            ["thread:child", day("11-10")],
            ["thread:archived", day("10-15")],
          ],
        );
        const recent = yield* recall.listThreads(SCOUT, { ...base, from: day("11-05") });
        assert.deepEqual(
          recent.map((thread) => thread.threadId),
          ["thread:main", "thread:child"],
        );
      }),
    ),
  );

  it.effect("reads the messages around one, in order", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        const window = yield* recall.readAround(SCOUT, {
          messageId: MessageId.make("m:reply"),
          around: 1,
        });
        assert.equal(window?.threadId, "thread:main");
        assert.equal(window?.title, "主线程");
        assert.deepEqual(
          window?.messages.map((message) => [message.messageId, message.author, message.text]),
          [
            ["m:old-decision", "user", "我们决定部署方案用蓝绿发布。"],
            ["m:reply", "assistant", "好的，记下了。"],
            ["m:new-decision", "user", "改主意了：部署方案改成滚动发布。"],
          ],
        );
      }),
    ),
  );
});
