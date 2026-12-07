import {
  BotId,
  botDispatchedTag,
  botThreadTag,
  type BotHomeElsewhere,
  botGroupThreadTag,
  BotGroupId,
  EnvironmentId,
  type OrchestrationV2ThreadHandoff,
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
const NOW_ISO = "2026-12-07T08:00:00.000Z";
const GROUP = BotGroupId.make("8a1b2c3d-4e5f-4a6b-9c7d-0e1f2a3b4c5d");
const BOT = BotId.make("5f0c9a52-7f8e-4c1a-9b6d-1e2f3a4b5c6d");

const runningShell = (id: string, ...tags: ReadonlyArray<string>): OrchestrationV2ThreadShell => {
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
    tags: [...tags],
  };
};

const hostWith = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => {
  const interrupted: Array<ThreadId> = [];
  const handoffs = new Map<ThreadId, OrchestrationV2ThreadHandoff>();
  const withHandoff = (shell: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell => {
    const handoff = handoffs.get(shell.id);
    return handoff === undefined ? shell : { ...shell, handoff };
  };
  const layer = BotMoveHostLive.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getShellSnapshot: () =>
            Effect.sync(() => ({
              schemaVersion: 2,
              snapshotSequence: 1,
              threads: threads.map(withHandoff),
              archivedThreads: [],
            })),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          interruptThread: (input) =>
            Effect.sync(() => {
              interrupted.push(input.threadId);
              return {} as never;
            }),
          getThreadShell: (threadId) =>
            Effect.sync(() => {
              const shell = threads.find((candidate) => candidate.id === threadId);
              return shell === undefined ? null : withHandoff(shell);
            }),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type !== "thread.handoff.update") return {} as never;
              if (command.handoff === null) handoffs.delete(command.threadId);
              else handoffs.set(command.threadId, command.handoff);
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
  return { interrupted, handoffs, layer };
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

  it.effect(
    "holds every thread of a moving bot until it is back, and its main thread points there",
    () => {
      const main = runningShell("thread:main", botThreadTag(BOT));
      const group = runningShell("thread:group", botThreadTag(BOT), botGroupThreadTag(GROUP));
      const task = runningShell("thread:task", botThreadTag(BOT));
      const project = runningShell("thread:project");
      const { handoffs, layer } = hostWith([main, group, task, project]);
      const home: BotHomeElsewhere = {
        state: "moving",
        moveId: "bot-move-0f3c2a1e-5b7d-4c9e-8a6f-2d4b1c3e5f70",
        environmentId: EnvironmentId.make("env-mini"),
        label: "Mini",
        since: NOW_ISO,
      };
      return Effect.gen(function* () {
        const host = yield* BotMoveHost;
        const mark = { botId: BOT, mainThreadId: main.id, home };
        yield* host.markThreads({ ...mark, state: "moving" });
        for (const thread of [main, group, task]) {
          assert.equal(handoffs.get(thread.id)?.state, "departing", thread.id);
        }
        assert.isFalse(handoffs.has(project.id));

        // Withdrawn: every thread takes turns again.
        yield* host.releaseThreads(BOT);
        assert.equal(handoffs.size, 0);

        yield* host.markThreads({ ...mark, state: "moving" });
        yield* host.markThreads({
          ...mark,
          state: "moved",
          destinationThreadId: ThreadId.make("thread:there"),
        });
        assert.equal(handoffs.get(main.id)?.state, "departed");
        // A departing thread has no continuation there, so no client follows it anywhere.
        assert.equal(handoffs.get(group.id)?.state, "departing");
        assert.equal(handoffs.get(task.id)?.state, "departing");

        // Back here: the held threads run again; the copy its main thread left stays read-only.
        yield* host.releaseThreads(BOT);
        assert.isFalse(handoffs.has(task.id));
        assert.isFalse(handoffs.has(group.id));
        assert.equal(handoffs.get(main.id)?.state, "departed");
      }).pipe(Effect.provide(layer));
    },
  );
});
