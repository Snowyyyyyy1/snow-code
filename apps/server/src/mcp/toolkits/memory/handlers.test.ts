import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  botDispatchedTag,
  type BotId,
  botThreadTag,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as BotMemoryStore from "../../../bots/BotMemoryStore.ts";
import * as BotRecall from "../../../bots/BotRecall.ts";
import * as BotStore from "../../../bots/BotStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as MemoryHandlers from "./handlers.ts";
import { MemoryToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:memory");
const MEMORY_TOOLS = [
  "memory_write",
  "memory_read",
  "memory_list",
  "memory_search",
  "memory_delete",
  "recall",
];

const threadScope = (threadId: ThreadId): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId,
  requestNamespace: threadId,
  thread: {
    threadId,
    providerSessionId: threadId,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const threadsTagged = (tagsByThread: ReadonlyMap<ThreadId, ReadonlyArray<string>>) =>
  Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.succeed({
        ...liveThreadShell(threadId),
        tags: [...(tagsByThread.get(threadId) ?? [])],
      }),
    getThreadRecords: (threadId) =>
      Effect.succeed({
        runs: [
          { status: "running", ordinal: 1, userMessageId: MessageId.make(`${threadId}:asked`) },
        ],
      } as never),
  });

it.effect("acts only on the calling thread's bot and refuses threads without one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-memory-tools-" });
    const stores = BotMemoryStore.layer.pipe(
      Layer.provideMerge(BotStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
    );
    yield* Effect.gen(function* () {
      const bots = yield* BotStore.BotStore;
      const scout = yield* bots.create({ displayName: "Scout" });
      const ranger = yield* bots.create({ displayName: "Ranger" });
      const scoutThread = ThreadId.make("thread:scout");
      const dispatchedThread = ThreadId.make("thread:dispatched");
      const rangerThread = ThreadId.make("thread:ranger");
      const plainThread = ThreadId.make("thread:plain");
      const threads = threadsTagged(
        new Map([
          [scoutThread, ["pinned", botThreadTag(scout.id)]],
          [dispatchedThread, [botDispatchedTag(scout.id)]],
          [rangerThread, [botThreadTag(ranger.id)]],
          [plainThread, ["pinned"]],
        ]),
      );
      const toolkit = yield* MemoryToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(MemoryHandlers.layer)),
      );
      const as = (threadId: ThreadId) =>
        Effect.succeed(
          <Name extends keyof typeof MemoryToolkit.tools>(
            name: Name,
            params: Parameters<typeof toolkit.handle<Name>>[1],
          ) =>
            toolkit.handle(name, params).pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((parts) => parts.at(-1)?.result),
              Effect.provide(
                Layer.mergeAll(
                  threads,
                  Layer.succeed(McpInvocationContext.McpInvocationContext, threadScope(threadId)),
                ),
              ),
            ),
        );
      const memories = yield* BotMemoryStore.BotMemoryStore;
      const key = { type: "feedback", slug: "reply-style" } as const;

      const scoutCalls = yield* as(scoutThread);
      expect(
        yield* scoutCalls("memory_write", {
          ...key,
          name: "回复风格",
          description: "简短",
          body: "用户喜欢简短的中文回复。",
        }),
      ).toEqual({ ...key, created: true });
      expect(yield* scoutCalls("memory_search", { query: "中文回复" })).toMatchObject({
        matches: [{ ...key, name: "回复风格" }],
      });
      expect((yield* memories.list(scout.id)).map((entry) => entry.slug)).toEqual(["reply-style"]);
      const source = { threadId: scoutThread, messageId: MessageId.make("thread:scout:asked") };
      expect(yield* scoutCalls("memory_read", key)).toMatchObject({ source });
      expect(yield* scoutCalls("memory_list", {})).toEqual({
        memories: [
          {
            ...key,
            name: "回复风格",
            description: "简短",
            updatedAt: "1970-01-01T00:00:00.000Z",
            source,
          },
        ],
      });

      const rangerCalls = yield* as(rangerThread);
      expect(yield* rangerCalls("memory_list", {})).toEqual({ memories: [] });
      expect(yield* rangerCalls("memory_read", key)).toMatchObject({ code: "invalid_request" });
      expect(yield* rangerCalls("memory_search", { query: "中文" })).toEqual({ matches: [] });
      expect(yield* rangerCalls("memory_delete", key)).toMatchObject({ code: "invalid_request" });
      expect(yield* memories.list(scout.id)).toHaveLength(1);

      for (const nonBotThread of [plainThread, dispatchedThread]) {
        const calls = yield* as(nonBotThread);
        for (const call of [
          calls("memory_list", {}),
          calls("memory_read", key),
          calls("memory_search", { query: "中文" }),
          calls("memory_delete", key),
        ]) {
          expect(yield* call).toMatchObject({ code: "capability_denied" });
        }
      }
      expect(yield* memories.list(scout.id)).toHaveLength(1);
    }).pipe(Effect.provide(stores));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("recall searches the calling bot's threads and links each hit", () =>
  Effect.gen(function* () {
    const scout = "6f1c2a52-4c4e-4d8e-9a43-1b2f9d1c0a01" as BotId;
    const ranger = "0e7f9c3d-2b1a-4f5e-8d6c-7a9b0c1d2e03" as BotId;
    const scoutThread = ThreadId.make("thread:scout");
    const rangerThread = ThreadId.make("thread:ranger");
    const plainThread = ThreadId.make("thread:plain");
    const sql = yield* SqlClient.SqlClient;
    for (const [threadId, tags] of [
      [scoutThread, [botThreadTag(scout)]],
      [rangerThread, [botThreadTag(ranger)]],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (
          ${threadId}, 'project:any', '发布计划', 'codex', 'auto', 'default',
          '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', ${JSON.stringify({ tags })}
        )
      `;
      for (const [suffix, at] of [
        ["a", "2026-11-01T23:30:00.000Z"],
        ["b", "2026-11-02T08:00:00.000Z"],
      ] as const) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            ${`${threadId}:${suffix}`}, ${threadId}, 'user', 0, ${at}, ${at},
            ${JSON.stringify({ text: `发布用蓝绿 ${suffix}`, createdBy: "user" })}
          )
        `;
      }
    }
    const toolkit = yield* MemoryToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(MemoryHandlers.layer)),
    );
    const recall = (threadId: ThreadId, params: Parameters<typeof toolkit.handle<"recall">>[1]) =>
      toolkit.handle("recall", params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.provide(
          Layer.mergeAll(
            threadsTagged(
              new Map([
                [scoutThread, [botThreadTag(scout)]],
                [rangerThread, [botThreadTag(ranger)]],
                [plainThread, []],
              ]),
            ),
            Layer.succeed(McpInvocationContext.McpInvocationContext, threadScope(threadId)),
          ),
        ),
      );
    const link = formatThreadLink({ environmentId, threadId: scoutThread }, "发布计划");

    expect(yield* recall(scoutThread, { query: "蓝绿", to: "2026-11-01" })).toEqual({
      hits: [
        {
          thread: link,
          threadId: scoutThread,
          title: "发布计划",
          messageId: `${scoutThread}:a`,
          author: "user",
          at: "2026-11-01T23:30:00.000Z",
          snippet: "发布用蓝绿 a",
        },
      ],
    });
    expect(yield* recall(scoutThread, {})).toMatchObject({
      threads: [
        {
          thread: link,
          threadId: scoutThread,
          archived: false,
          subagent: false,
          messageCount: 2,
          preview: "user: 发布用蓝绿 b",
        },
      ],
    });
    expect(yield* recall(scoutThread, { threadId: scoutThread, limit: 1 })).toEqual({
      thread: link,
      threadId: scoutThread,
      title: "发布计划",
      messages: [
        {
          messageId: `${scoutThread}:b`,
          author: "user",
          at: "2026-11-02T08:00:00.000Z",
          text: "发布用蓝绿 b",
        },
      ],
    });
    for (const before of [`${scoutThread}:b`, "2026-11-02"]) {
      expect(yield* recall(scoutThread, { threadId: scoutThread, before })).toMatchObject({
        messages: [{ messageId: `${scoutThread}:a` }],
      });
    }
    for (const params of [
      { threadId: rangerThread },
      { threadId: scoutThread, before: `${rangerThread}:a` },
    ]) {
      expect(yield* recall(scoutThread, params)).toMatchObject({ code: "invalid_request" });
    }
    expect(
      yield* recall(scoutThread, { messageId: MessageId.make(`${scoutThread}:b`), around: 1 }),
    ).toMatchObject({
      thread: link,
      messages: [{ messageId: `${scoutThread}:a` }, { messageId: `${scoutThread}:b` }],
    });
    expect(
      yield* recall(scoutThread, { messageId: MessageId.make(`${rangerThread}:a`) }),
    ).toMatchObject({ code: "invalid_request" });
    expect(yield* recall(plainThread, { query: "蓝绿" })).toMatchObject({
      code: "capability_denied",
    });
  }).pipe(
    Effect.provide(
      BotRecall.layer.pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("lists the memory tools only to threads bound to a bot, recall without a search", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const botId = "00000000-0000-4000-8000-000000000001" as BotId;
      const tagsByThread = new Map<ThreadId, ReadonlyArray<string>>([
        [ThreadId.make("botToken"), [botThreadTag(botId)]],
        [ThreadId.make("plainToken"), ["pinned"]],
      ]);
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(McpHttpServer.layerMemoryToolkit, McpHttpServer.layerToolSearch),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(threadScope(ThreadId.make(token))),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            threadsTagged(tagsByThread),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (threadId) =>
                Effect.succeed({ tags: [...(tagsByThread.get(threadId) ?? [])] } as never),
            }),
            Layer.mock(BotMemoryStore.BotMemoryStore)({}),
            Layer.mock(BotRecall.BotRecall)({}),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const listedTools = (token: string, exposure?: "deferred" | "deferred-proxy") =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const listed = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
              "application/json",
            ),
          });
          const body = (yield* listed.json) as {
            readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
          };
          return body.result.tools.map((tool) => tool.name);
        });

      expect((yield* listedTools("botToken")).toSorted()).toEqual(MEMORY_TOOLS.toSorted());
      expect(yield* listedTools("plainToken")).toEqual([]);
      // A deferring client lists recall without searching, in bot threads only.
      expect((yield* listedTools("botToken", "deferred")).toSorted()).toEqual([
        "recall",
        "tool_search",
      ]);
      expect((yield* listedTools("botToken", "deferred-proxy")).toSorted()).toEqual([
        "recall",
        "tool_call",
        "tool_search",
      ]);
      expect(yield* listedTools("plainToken", "deferred")).toEqual(["tool_search"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
