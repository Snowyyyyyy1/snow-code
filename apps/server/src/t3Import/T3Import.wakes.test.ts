import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderTurnStartServiceTestkit from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { runImport } from "./T3Import.ts";

const layerPlatform = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-import-wakes-" });
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("an imported database must not open a provider session"),
  } as ProviderAdapter.ProviderAdapterV2["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const noEnrichment = {
  repositoryIdentity: null,
  faviconPath: null,
  repositoryIdentityResolved: false,
};

/** The orchestration runtime of one server start on `dbPath`, without provider processes. */
const layerServerOn = (dbPath: string) =>
  Layer.mergeAll(
    RuntimeLayer.layer,
    RuntimeLayer.layerEventSink,
    ThreadCommandExecutor.layer,
    EffectOutbox.layer,
  ).pipe(
    Layer.provideMerge(Layer.merge(RuntimeLayer.layerProjectService, WorktreeSetupTracker.layer)),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
        peek: () => Effect.succeed(noEnrichment),
        getAvailable: () => Effect.succeed(noEnrichment),
        request: () => Effect.void,
        invalidate: () => Effect.void,
      }),
    ),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
    Layer.provide(
      CheckpointStore.layer.pipe(
        Layer.provide(VcsDriverRegistry.layer),
        Layer.provide(VcsProcess.layer),
        Layer.provide(layerServerConfig),
        Layer.provide(layerPlatform),
      ),
    ),
    Layer.provide(layerServerConfig),
    // As the import leaves it: Continue threads after restarts is off.
    Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
    Layer.provide(
      Layer.merge(
        ModelManifest.layerTest,
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (instanceId) =>
            Effect.succeed(
              instanceId === providerInstance.instanceId ? providerInstance : undefined,
            ),
          listInstances: Effect.succeed([providerInstance]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.never,
        }),
      ),
    ),
    Layer.provide(layerPlatform),
  );

const projectId = ProjectId.make("project:t3-import-wakes");
const parentThreadId = ThreadId.make("thread:t3-import-wakes-parent");
const parentRunId = RunId.make("run:t3-import-wakes-parent");
const childThreadId = ThreadId.make("thread:t3-import-wakes-child");
const childTaskId = NodeId.make("node:t3-import-wakes-child-task");
const deliveryThreadId = ThreadId.make("thread:t3-import-wakes-delivery");
const deliveryRunId = RunId.make("run:t3-import-wakes-delivery");
const deliveredTaskId = NodeId.make("node:t3-import-wakes-delivered-task");
const steerThreadId = ThreadId.make("thread:t3-import-wakes-steer");
const steerRunId = RunId.make("run:t3-import-wakes-steer");
const steerMessageId = MessageId.make("message:t3-import-wakes-steer");
const threadIds = [parentThreadId, childThreadId, deliveryThreadId, steerThreadId];

const providerThreadOf = (threadId: ThreadId) =>
  ProviderThreadId.make(`provider-thread:${threadId}`);

const providerThread = (threadId: ThreadId, now: DateTime.Utc): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:provider-thread:${threadId}`),
  type: "provider-thread.updated",
  threadId,
  driver,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: now,
  payload: {
    id: providerThreadOf(threadId),
    driver,
    providerInstanceId: modelSelection.instanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  },
});

const runUpdated = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly delegatedTaskId?: NodeId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${input.runId}`),
  type: "run.updated",
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: 1,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: providerThreadOf(input.threadId),
    userMessageId: MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.delegatedTaskId === undefined ? {} : { delegatedTaskId: input.delegatedTaskId }),
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});

const appOwnedTask = (input: {
  readonly id: NodeId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly childThreadId: ThreadId | null;
  readonly status: "running" | "completed";
  readonly completionDelivery?: { readonly state: "claimed"; readonly observedByRunId: null };
  readonly now: DateTime.Utc;
}): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${input.id}`),
  type: "subagent.updated",
  threadId: input.threadId,
  runId: input.runId,
  nodeId: input.id,
  driver,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.id,
    threadId: input.threadId,
    runId: input.runId,
    parentNodeId: NodeId.make(`node:${input.runId}:root`),
    origin: "app_owned",
    createdBy: "agent",
    driver,
    providerInstanceId: modelSelection.instanceId,
    providerThreadId: null,
    childThreadId: input.childThreadId,
    nativeTaskRef: null,
    prompt: "Review the diff.",
    title: null,
    model: null,
    completionWake: "always",
    ...(input.completionDelivery === undefined
      ? {}
      : { completionDelivery: input.completionDelivery }),
    status: input.status,
    result: input.status === "running" ? null : "child finished",
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    updatedAt: input.now,
  },
});

/** T3 Code's state while it runs: a delegated task in flight, a reserved wake, an unread steer. */
const seedRunningT3Code = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* projects.create({
    commandId: CommandId.make("command:t3-import-wakes:project"),
    projectId,
    title: "Imported",
    workspaceRoot: "/workspace/imported",
  });
  for (const threadId of [parentThreadId, deliveryThreadId, steerThreadId]) {
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:t3-import-wakes:create:${threadId}`),
      threadId,
      projectId,
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
  }
  const openCohort = { disposition: "open", nextGeneration: 1, delivery: null } as const;
  yield* sink.write({
    commandId: CommandId.make("command:t3-import-wakes:seed"),
    events: [
      ...threadIds.map((threadId) => providerThread(threadId, now)),
      // The parent waits on a delegated task whose child is still running.
      runUpdated({
        threadId: parentThreadId,
        runId: parentRunId,
        status: "running",
        delegatedCompletion: openCohort,
        now,
      }),
      appOwnedTask({
        id: childTaskId,
        threadId: parentThreadId,
        runId: parentRunId,
        childThreadId,
        status: "running",
        now,
      }),
      {
        id: EventId.make("event:t3-import-wakes:child"),
        type: "thread.created",
        threadId: childThreadId,
        occurredAt: now,
        payload: {
          createdBy: "agent",
          creationSource: "server",
          id: childThreadId,
          projectId,
          title: "Delegated task",
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId,
            relationshipToParent: "subagent",
            rootThreadId: parentThreadId,
          },
          forkedFrom: { type: "node", nodeId: childTaskId },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
      runUpdated({
        threadId: childThreadId,
        runId: RunId.make("run:t3-import-wakes-child"),
        status: "running",
        delegatedTaskId: childTaskId,
        now,
      }),
      // A finished task whose wake is reserved but not yet sent.
      runUpdated({
        threadId: deliveryThreadId,
        runId: deliveryRunId,
        status: "completed",
        delegatedCompletion: {
          disposition: "open",
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: MessageId.make("message:t3-import-wakes-delivery"),
            taskIds: [deliveredTaskId],
          },
        },
        now,
      }),
      appOwnedTask({
        id: deliveredTaskId,
        threadId: deliveryThreadId,
        runId: deliveryRunId,
        childThreadId: null,
        status: "completed",
        completionDelivery: { state: "claimed", observedByRunId: null },
        now,
      }),
      // A running turn with a steer the agent has not read yet.
      runUpdated({ threadId: steerThreadId, runId: steerRunId, status: "running", now }),
      {
        id: EventId.make("event:t3-import-wakes:steer-message"),
        type: "message.updated",
        threadId: steerThreadId,
        occurredAt: now,
        payload: {
          id: steerMessageId,
          threadId: steerThreadId,
          runId: steerRunId,
          nodeId: null,
          createdBy: "user",
          creationSource: "web",
          role: "user",
          text: "Also update the docs.",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        id: EventId.make("event:t3-import-wakes:steer-item"),
        type: "turn-item.updated",
        threadId: steerThreadId,
        runId: steerRunId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("turn-item:t3-import-wakes-steer"),
          threadId: steerThreadId,
          runId: steerRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "pending",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: now,
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: steerMessageId,
          inputIntent: "steer",
          text: "Also update the docs.",
          attachments: [],
        },
      },
    ],
  });
});

const ACTIVE_RUN_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);

it.effect("an imported database starts no turn and wakes no thread at its first start", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-import-wakes-" });
    const sourceDir = path.join(root, "t3");
    const stateDir = path.join(root, "snw");
    yield* seedRunningT3Code.pipe(
      Effect.provide(layerServerOn(path.join(sourceDir, "statev2.sqlite"))),
    );

    yield* runImport({ sourceDir, stateDir });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const runCount = (threadId: ThreadId) =>
        orchestrator.getThreadProjection(threadId).pipe(Effect.map(({ runs }) => runs.length));
      const runsBefore = yield* Effect.forEach(threadIds, runCount);
      const afterSequence = yield* sink.latestSequence();

      // The startup phases in order, as serverRuntimeStartup runs them.
      const recovery = yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService)
        .recover;
      yield* orchestrator.recoverDelegatedTasks;
      // The child's run ending reaches its parent through a reaction; wait for the task to end.
      yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === childTaskId &&
            stored.event.payload.status !== "running",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      // A later start offers every reserved delivery again.
      yield* orchestrator.recoverDelegatedTasks;

      assert.equal(recovery.terminalizedRuns, 3);
      assert.deepEqual(yield* Effect.forEach(threadIds, runCount), runsBefore);
      for (const threadId of threadIds) {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          projection.runs.filter((run) => ACTIVE_RUN_STATUSES.has(run.status)),
          [],
        );
        // A reserved delivery or a pending result is what the continuation worker turns into a turn.
        assert.deepEqual(
          projection.runs.flatMap((run) =>
            run.delegatedCompletion?.delivery == null ? [] : [run.id],
          ),
          [],
        );
        assert.deepEqual(
          projection.subagents.flatMap((task) =>
            task.completionDelivery?.state === "pending" ||
            task.completionDelivery?.state === "claimed"
              ? [task.id]
              : [],
          ),
          [],
        );
      }
      const turnStarts = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_effect_outbox
        WHERE status IN ('pending', 'running')
          AND effect_type IN ('provider-turn.start', 'provider-runtime.continue')
      `;
      assert.equal(turnStarts[0]?.count, 0);
    }).pipe(Effect.provide(layerServerOn(path.join(stateDir, "statev2.sqlite"))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
