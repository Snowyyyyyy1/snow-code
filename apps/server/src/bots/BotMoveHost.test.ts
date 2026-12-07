import {
  BotId,
  botDispatchedTag,
  botThreadTag,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { BotMoveHost } from "./BotMove.ts";
import * as BotMoveHostLive from "./BotMoveHost.ts";
import * as BotThreads from "./BotThreads.ts";

const NOW = DateTime.makeUnsafe("2026-12-07T08:00:00.000Z");
const BOT = BotId.make("5f0c9a52-7f8e-4c1a-9b6d-1e2f3a4b5c6d");

const runningShell = (id: string, tag: string): OrchestrationV2ThreadShell => {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: ProjectId.make("project-1"),
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "agent",
    creationSource: "server",
    activeRunId: RunId.make(`run:${id}`),
    latestRunId: RunId.make(`run:${id}`),
    status: "running",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    tags: [tag],
  };
};

const hostWith = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => {
  const interrupted: Array<ThreadId> = [];
  const layer = BotMoveHostLive.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 2,
              snapshotSequence: 1,
              threads,
              archivedThreads: [],
            }),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          interruptThread: (input) =>
            Effect.sync(() => {
              interrupted.push(input.threadId);
              return {} as never;
            }),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ThreadImportService.ThreadImportService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
        Layer.mock(BotThreads.BotThreads)({}),
      ),
    ),
  );
  return { interrupted, layer };
};

describe("BotMoveHost", () => {
  it.effect("leaves the bot's opened threads running: they are project threads", () => {
    const main = runningShell("thread:main", botThreadTag(BOT));
    const opened = runningShell("thread:opened", botDispatchedTag(BOT));
    const { interrupted, layer } = hostWith([main, opened]);
    return Effect.gen(function* () {
      const host = yield* BotMoveHost;
      assert.deepStrictEqual(yield* host.busyThreads(BOT), [main.id]);
      yield* host.stopTurns(BOT);
      assert.deepStrictEqual(interrupted, [main.id]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("calls the bot idle while only its opened threads run", () => {
    const { interrupted, layer } = hostWith([runningShell("thread:opened", botDispatchedTag(BOT))]);
    return Effect.gen(function* () {
      const host = yield* BotMoveHost;
      assert.deepStrictEqual(yield* host.busyThreads(BOT), []);
      yield* host.stopTurns(BOT);
      assert.deepStrictEqual(interrupted, []);
    }).pipe(Effect.provide(layer));
  });
});
