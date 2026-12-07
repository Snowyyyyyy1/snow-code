import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { botDispatchedTag, BotId, botThreadTag, MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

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
  readonly runId?: string;
  /** Stored as is instead of the text. */
  readonly payload?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (
        ${input.id}, ${input.threadId}, ${input.runId ?? null}, NULL, ${input.role ?? "user"}, 0,
        ${input.at}, ${input.at},
        ${input.payload ?? JSON.stringify({ text: input.text, createdBy: input.createdBy ?? "user" })}
      )
    `;
  });

const insertRun = (input: {
  readonly id: string;
  readonly threadId: string;
  readonly ordinal: number;
  readonly status: "rolled_back" | "cancelled";
  readonly started: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (
        ${input.id}, ${input.threadId}, ${input.ordinal}, 'codex', ${input.status}, ${day("11-21")},
        ${JSON.stringify({ startedAt: input.started ? day("11-21") : null })}
      )
    `;
  });

/** The turn item that shows a message of a run in the thread. */
const insertShownItem = (input: {
  readonly threadId: string;
  readonly runId: string;
  readonly messageId: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        ${`item:${input.messageId}`}, ${input.threadId}, ${input.runId}, 1, 'user_message',
        'completed', ${day("11-21")},
        ${JSON.stringify({ messageId: input.messageId, inputIntent: "turn_start" })}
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
  it.effect("leaves out messages the thread does not show", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        const main = "thread:main";
        yield* insertRun({
          id: "run:rewound",
          threadId: main,
          ordinal: 1,
          status: "rolled_back",
          started: true,
        });
        yield* insertMessage({
          id: "m:rewound",
          threadId: main,
          at: day("11-22"),
          text: "部署方案回滚了",
          role: "assistant",
          runId: "run:rewound",
        });
        yield* insertRun({
          id: "run:queued",
          threadId: main,
          ordinal: 2,
          status: "cancelled",
          started: false,
        });
        yield* insertMessage({
          id: "m:queued",
          threadId: main,
          at: day("11-23"),
          text: "部署方案排队中",
          runId: "run:queued",
        });
        yield* insertRun({
          id: "run:stopped",
          threadId: main,
          ordinal: 3,
          status: "cancelled",
          started: true,
        });
        yield* insertMessage({
          id: "m:stopped",
          threadId: main,
          at: day("11-24"),
          text: "部署方案停下了",
          runId: "run:stopped",
        });
        yield* insertShownItem({ threadId: main, runId: "run:stopped", messageId: "m:stopped" });
        yield* insertMessage({
          id: "async-answer:q1",
          threadId: main,
          at: day("11-25"),
          text: "部署方案用 A",
        });
        yield* insertMessage({
          id: "m:placeholder",
          threadId: main,
          at: day("11-26"),
          text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        });

        assert.deepEqual(
          (yield* recall.search(SCOUT, { ...base, query: "部署方案" })).map((hit) => hit.messageId),
          ["m:stopped", "m:new-decision", "m:child", "m:old-decision", "m:archived"],
        );
        const [listed] = yield* recall.listThreads(SCOUT, base);
        assert.deepInclude(listed, {
          threadId: ThreadId.make(main),
          lastActivityAt: day("11-24"),
          messageCount: 4,
          preview: "user: 部署方案停下了",
        });
        const window = yield* recall.readAround(SCOUT, {
          messageId: MessageId.make("m:new-decision"),
          around: 5,
        });
        assert.deepEqual(
          window?.messages.map((message) => message.messageId),
          ["m:old-decision", "m:reply", "m:new-decision", "m:stopped"],
        );
        const page = yield* recall.readThread(SCOUT, { threadId: ThreadId.make(main), limit: 10 });
        assert.deepEqual(
          page?.messages.map((message) => message.messageId),
          ["m:stopped", "m:new-decision", "m:reply", "m:old-decision"],
        );
      }),
    ),
  );

  it.effect("skips a message with a malformed payload instead of failing", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        yield* insertMessage({
          id: "m:malformed",
          threadId: "thread:main",
          at: day("11-27"),
          text: "",
          payload: "{部署方案",
        });
        assert.deepEqual(
          (yield* recall.search(SCOUT, { ...base, query: "部署方案", limit: 1 })).map(
            (hit) => hit.messageId,
          ),
          ["m:new-decision"],
        );
        assert.equal((yield* recall.listThreads(SCOUT, base))[0]?.messageCount, 3);
      }),
    ),
  );

  it.effect(
    "matches Chinese and Japanese runs by their words, and folds case and apostrophes",
    () =>
      withRecall((recall) =>
        Effect.gen(function* () {
          yield* insertMessage({
            id: "m:failed",
            threadId: "thread:main",
            at: day("11-21"),
            text: "上周部署的时候又失败了，回头查日志。",
          });
          yield* insertMessage({
            id: "m:japanese",
            threadId: "thread:main",
            at: day("11-22"),
            text: "昨日のデプロイはまた失敗した",
          });
          yield* insertMessage({
            id: "m:apostrophe",
            threadId: "thread:main",
            at: day("11-23"),
            text: "Don't ship the Lakebed build",
          });
          const ids = (query: string) =>
            recall
              .search(SCOUT, { ...base, query })
              .pipe(Effect.map((hits) => hits.map((hit) => hit.messageId)));
          assert.deepEqual(yield* ids("部署失败"), ["m:failed"]);
          assert.deepEqual(yield* ids("我们上周部署失败的问题"), []);
          assert.deepEqual(yield* ids("上周部署失败了"), ["m:failed"]);
          assert.deepEqual(yield* ids("デプロイが失敗"), ["m:japanese"]);
          assert.deepEqual(yield* ids("DON’T lakebed"), ["m:apostrophe"]);
          assert.deepEqual(yield* ids('"部署方案"'), [
            "m:new-decision",
            "m:child",
            "m:old-decision",
            "m:archived",
          ]);
        }),
      ),
  );

  it.effect("shows each matched word in a snippet of about the same size", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        const text = `Lakebed ${"filler words here ".repeat(30)}then the heron migration finished.`;
        yield* insertMessage({ id: "m:long", threadId: "thread:main", at: day("11-21"), text });
        const [hit] = yield* recall.search(SCOUT, { ...base, query: "lakebed heron" });
        assert.include(hit?.snippet, "Lakebed");
        assert.include(hit?.snippet, "heron migration");
        assert.include(hit?.snippet, " … ");
        assert.isAtMost(hit?.snippet.length ?? 0, 250);
      }),
    ),
  );

  it.effect("lists each thread with its message count and a preview of its latest message", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        yield* insertMessage({
          id: "m:long-reply",
          threadId: "thread:main",
          at: day("11-21"),
          role: "assistant",
          text: `收到。${"细节".repeat(100)}`,
        });
        const threads = yield* recall.listThreads(SCOUT, base);
        assert.deepEqual(
          threads.map((thread) => [thread.threadId, thread.messageCount]),
          [
            ["thread:main", 4],
            ["thread:child", 1],
            ["thread:archived", 1],
          ],
        );
        assert.equal(threads[0]?.preview, `assistant: 收到。${"细节".repeat(58)}细…`);
        assert.equal(threads[1]?.preview, "agent: 子任务汇报：部署方案已验证");
      }),
    ),
  );

  it.effect("pages through one of the bot's threads, newest first", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        const main = ThreadId.make("thread:main");
        const ids = (page: BotRecall.RecallWindow | null) =>
          page?.messages.map((message) => message.messageId);
        assert.deepEqual(ids(yield* recall.readThread(SCOUT, { threadId: main, limit: 2 })), [
          "m:new-decision",
          "m:reply",
        ]);
        assert.deepEqual(
          ids(
            yield* recall.readThread(SCOUT, {
              threadId: main,
              limit: 2,
              before: { messageId: MessageId.make("m:reply") },
            }),
          ),
          ["m:old-decision"],
        );
        assert.deepEqual(
          ids(
            yield* recall.readThread(SCOUT, {
              threadId: main,
              limit: 10,
              before: { at: day("11-02") },
            }),
          ),
          ["m:reply", "m:old-decision"],
        );
        const archived = yield* recall.readThread(SCOUT, {
          threadId: ThreadId.make("thread:archived"),
          limit: 10,
        });
        assert.deepInclude(archived, { title: "Old plan", archived: true });
        for (const threadId of ["thread:ranger", "thread:deleted", "thread:plain"]) {
          assert.isNull(
            yield* recall.readThread(SCOUT, { threadId: ThreadId.make(threadId), limit: 10 }),
          );
        }
        assert.isNull(
          yield* recall.readThread(SCOUT, {
            threadId: main,
            limit: 10,
            before: { messageId: MessageId.make("m:archived") },
          }),
        );
      }),
    ),
  );

  it.effect("knows when the owner last wrote, not counting agents, task prompts or replies", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        const keeper = BotId.make("3a8d5e21-9c4b-4f6a-b2d7-0e1f2a3b4c05");
        assert.isNull(yield* recall.latestOwnerMessageAt(keeper));
        yield* insertThread({ id: "thread:keeper", tags: [botThreadTag(keeper)] });
        const message = (id: string, at: string, extra: Record<string, unknown> = {}) =>
          insertMessage({
            id,
            threadId: "thread:keeper",
            at,
            text: id,
            payload: JSON.stringify({ text: id, createdBy: "user", ...extra }),
          });
        yield* message("m:keeper-owner", day("12-01"));
        yield* message("m:keeper-agent", day("12-02"), { createdBy: "agent" });
        yield* message("m:keeper-task", day("12-03"), { scheduledTaskId: "scheduled-task:any" });
        yield* insertMessage({
          id: "m:keeper-reply",
          threadId: "thread:keeper",
          at: day("12-04"),
          text: "reply",
          role: "assistant",
        });
        assert.strictEqual(yield* recall.latestOwnerMessageAt(keeper), day("12-01"));
      }),
    ),
  );

  it.effect("recalls threads the bot dispatched with bot-dispatched tags", () =>
    withRecall((recall) =>
      Effect.gen(function* () {
        const dispatcher = BotId.make("3a8d5e21-9c4b-4f6a-b2d7-0e1f2a3b4c06");
        const dispatchedId = ThreadId.make("thread:dispatched-project");
        yield* insertThread({
          id: dispatchedId,
          title: "Fix flaky CI",
          tags: [botDispatchedTag(dispatcher)],
        });
        yield* insertMessage({
          id: "m:dispatched-result",
          threadId: dispatchedId,
          at: day("12-05"),
          text: "Dispatched worker fixed the timeout race.",
          role: "assistant",
        });

        const hits = yield* recall.search(dispatcher, { query: "timeout race", limit: 10 });
        assert.deepEqual(
          hits.map((hit) => hit.threadId),
          [dispatchedId],
        );
        const listed = yield* recall.listThreads(dispatcher, { limit: 10 });
        assert.deepEqual(
          listed.map((thread) => thread.threadId),
          [dispatchedId],
        );
        const read = yield* recall.readThread(dispatcher, { threadId: dispatchedId, limit: 10 });
        assert.deepEqual(
          read?.messages.map((message) => message.messageId),
          [MessageId.make("m:dispatched-result")],
        );
        assert.isNull(yield* recall.readThread(RANGER, { threadId: dispatchedId, limit: 10 }));
      }),
    ),
  );
});
