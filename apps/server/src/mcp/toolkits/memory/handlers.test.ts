import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type BotId,
  botThreadTag,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as BotMemoryStore from "../../../bots/BotMemoryStore.ts";
import * as BotStore from "../../../bots/BotStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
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
      const rangerThread = ThreadId.make("thread:ranger");
      const plainThread = ThreadId.make("thread:plain");
      const threads = threadsTagged(
        new Map([
          [scoutThread, ["pinned", botThreadTag(scout.id)]],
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

      const rangerCalls = yield* as(rangerThread);
      expect(yield* rangerCalls("memory_list", {})).toEqual({ memories: [] });
      expect(yield* rangerCalls("memory_read", key)).toMatchObject({ code: "invalid_request" });
      expect(yield* rangerCalls("memory_search", { query: "中文" })).toEqual({ matches: [] });
      expect(yield* rangerCalls("memory_delete", key)).toMatchObject({ code: "invalid_request" });
      expect(yield* memories.list(scout.id)).toHaveLength(1);

      const plainCalls = yield* as(plainThread);
      for (const call of [
        plainCalls("memory_list", {}),
        plainCalls("memory_read", key),
        plainCalls("memory_search", { query: "中文" }),
        plainCalls("memory_delete", key),
      ]) {
        expect(yield* call).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* memories.list(scout.id)).toHaveLength(1);
    }).pipe(Effect.provide(stores));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("lists the memory tools only to threads bound to a bot", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const botId = "00000000-0000-4000-8000-000000000001" as BotId;
      const tagsByThread = new Map<ThreadId, ReadonlyArray<string>>([
        [ThreadId.make("botToken"), [botThreadTag(botId)]],
        [ThreadId.make("plainToken"), ["pinned"]],
      ]);
      const serverLayer = McpHttpServer.layerMcpTransport(McpHttpServer.layerMemoryToolkit).pipe(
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
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const listedTools = (token: string) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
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
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
