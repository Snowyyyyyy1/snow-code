import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type Bot,
  botDispatchedTag,
  BotId,
  botThreadTag,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BotReportReactor from "./BotReportReactor.ts";
import * as BotStore from "./BotStore.ts";

const botId = BotId.make("6f1c2a52-4c4e-4d8e-9a43-1b2f9d1c0a01");
const mainThreadId = ThreadId.make("thread:bot-report-main");
const projectId = ProjectId.make("project:bot-report");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for bot report tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const bot = { id: botId, mainThreadId } as Bot;

const layerTest = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const runtime = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "bot-report-reactor" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
  return BotReportReactor.layer.pipe(
    Layer.provideMerge(runtime),
    Layer.provideMerge(
      Layer.mock(BotStore.BotStore)({
        get: () => Effect.succeed(bot),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:bot-report")),
      }),
    ),
  );
};

const createThread = Effect.fnUntraced(function* (input: {
  readonly prefix: string;
  readonly threadId: ThreadId;
  readonly tags?: ReadonlyArray<string>;
  readonly initialSenderThreadId?: ThreadId;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${input.prefix}:create:${input.threadId}`),
    threadId: input.threadId,
    projectId,
    title: `Thread ${input.threadId}`,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    tags: input.tags ?? [botThreadTag(botId)],
    createdBy: "agent",
    creationSource: "mcp",
    ...(input.initialSenderThreadId === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`message:${input.prefix}:brief`),
            text: "Fix the login crash and report back.",
            attachments: [],
            senderThreadId: input.initialSenderThreadId,
          },
        }),
  });
});

const startMainTurn = Effect.fnUntraced(function* (prefix: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`${prefix}:main-turn`),
    threadId: mainThreadId,
    messageId: MessageId.make(`message:${prefix}:main-turn`),
    text: "Work on this with me.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
});

const addAssistantAnswer = Effect.fnUntraced(function* (
  prefix: string,
  childThreadId: ThreadId,
  run: OrchestrationV2Run,
  text: string,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  yield* projections.apply({
    id: EventId.make(`event:${prefix}:assistant`),
    type: "message.updated",
    threadId: childThreadId,
    occurredAt: now,
    payload: {
      id: MessageId.make(`message:${prefix}:assistant`),
      threadId: childThreadId,
      runId: run.id,
      nodeId: null,
      role: "assistant",
      text,
      attachments: [],
      streaming: false,
      createdBy: "agent",
      creationSource: "provider",
      createdAt: now,
      updatedAt: now,
    },
  });
});

const finishRun = Effect.fnUntraced(function* (input: {
  readonly prefix: string;
  readonly childThreadId: ThreadId;
  readonly run: OrchestrationV2Run;
  readonly status: "completed" | "failed" | "interrupted" | "cancelled";
  readonly times?: number;
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const reactor = yield* BotReportReactor.BotReportReactor;
  const now = yield* DateTime.now;
  const event = {
    id: EventId.make(`event:${input.prefix}:finished`),
    type: "run.updated",
    threadId: input.childThreadId,
    runId: input.run.id,
    occurredAt: now,
    payload: { ...input.run, status: input.status, completedAt: now },
  } satisfies OrchestrationV2DomainEvent;
  yield* eventSink.write({ events: [event] });
  for (let index = 0; index < (input.times ?? 1); index += 1) {
    yield* reactor.handle(event);
  }
});

const setup = Effect.fnUntraced(function* (
  prefix: string,
  options: {
    readonly childStartedByMain?: boolean;
    readonly childTags?: ReadonlyArray<string>;
  } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const childThreadId = ThreadId.make(`thread:${prefix}:child`);
  yield* createThread({ prefix: `${prefix}:main`, threadId: mainThreadId });
  yield* startMainTurn(`${prefix}:main`);
  yield* createThread({
    prefix: `${prefix}:child`,
    threadId: childThreadId,
    tags: options.childTags ?? [botDispatchedTag(botId)],
    ...(options.childStartedByMain === false ? {} : { initialSenderThreadId: mainThreadId }),
  });
  const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;
  return { orchestrator, projections, childThreadId, childRun };
});

const systemReports = <T extends { readonly text: string }>(messages: ReadonlyArray<T>) =>
  messages.filter((message) => message.text.includes("Snow Code server report"));

describe("BotReportReactor", () => {
  it.effect("queues one system report when a main-thread run completes without a report", () =>
    Effect.gen(function* () {
      const { projections, childThreadId, childRun } = yield* setup("complete");
      assert.equal(yield* projections.countActiveThreadsStartedBy(mainThreadId), 1);
      yield* addAssistantAnswer("complete", childThreadId, childRun, "Fixed the login crash.");
      yield* finishRun({ prefix: "complete", childThreadId, run: childRun, status: "completed" });

      const main = yield* projections.getThreadRecords(mainThreadId, ["messages", "runs"]);
      const [report] = systemReports(main.messages);
      assert.isDefined(report);
      assert.include(report?.text ?? "", "system report, not a message from the user");
      assert.include(report?.text ?? "", String(childThreadId));
      assert.include(report?.text ?? "", "End state: completed");
      assert.include(report?.text ?? "", "Fixed the login crash.");
      assert.equal(report?.createdBy, "agent");
      assert.equal(report?.creationSource, "server");
      assert.deepEqual(report?.notification?.source, { kind: "system", childThreadId });
      assert.equal(main.runs.find((run) => run.userMessageId === report?.id)?.status, "queued");
    }).pipe(Effect.provide(layerTest())),
  );

  it.effect("sends nothing when the child already reported to the main thread", () =>
    Effect.gen(function* () {
      const { orchestrator, projections, childThreadId, childRun } = yield* setup("reported");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("reported:child-report"),
        threadId: mainThreadId,
        messageId: MessageId.make("message:reported:child-report"),
        text: "Done: fixed the login crash.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: childThreadId,
      });
      yield* finishRun({ prefix: "reported", childThreadId, run: childRun, status: "completed" });

      const main = yield* projections.getThreadRecords(mainThreadId, ["messages"]);
      assert.deepEqual(systemReports(main.messages), []);
      assert.equal(
        main.messages.filter((message) => message.senderThreadId === childThreadId).length,
        1,
      );
    }).pipe(Effect.provide(layerTest())),
  );

  it.effect("sends nothing for a run the user typed in the child thread", () =>
    Effect.gen(function* () {
      const prefix = "user-child";
      const { orchestrator, projections, childThreadId } = yield* setup(prefix, {
        childStartedByMain: false,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${prefix}:typed`),
        threadId: childThreadId,
        messageId: MessageId.make(`message:${prefix}:typed`),
        text: "Actually, do this instead.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === MessageId.make(`message:${prefix}:typed`),
      )!;
      assert.equal(yield* projections.countActiveThreadsStartedBy(mainThreadId), 0);
      yield* finishRun({ prefix, childThreadId, run: childRun, status: "completed" });

      const main = yield* projections.getThreadRecords(mainThreadId, ["messages"]);
      assert.deepEqual(systemReports(main.messages), []);
    }).pipe(Effect.provide(layerTest())),
  );

  it.effect("counts an active user run in a thread the main thread started", () =>
    Effect.gen(function* () {
      const prefix = "count-user-run";
      const { orchestrator, projections, childThreadId, childRun } = yield* setup(prefix);
      yield* finishRun({ prefix, childThreadId, run: childRun, status: "completed" });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${prefix}:typed`),
        threadId: childThreadId,
        messageId: MessageId.make(`message:${prefix}:typed`),
        text: "I will take it from here.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      assert.equal(yield* projections.countActiveThreadsStartedBy(mainThreadId), 1);
    }).pipe(Effect.provide(layerTest())),
  );

  it.effect("reports a later main-thread message in a user-started child", () =>
    Effect.gen(function* () {
      const prefix = "later-main";
      const { orchestrator, projections, childThreadId } = yield* setup(prefix, {
        childStartedByMain: false,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${prefix}:typed`),
        threadId: childThreadId,
        messageId: MessageId.make(`message:${prefix}:typed`),
        text: "Try this yourself first.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const userRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === MessageId.make(`message:${prefix}:typed`),
      )!;
      yield* finishRun({
        prefix: `${prefix}:user`,
        childThreadId,
        run: userRun,
        status: "completed",
      });
      assert.deepEqual(
        systemReports((yield* projections.getThreadRecords(mainThreadId, ["messages"])).messages),
        [],
      );

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${prefix}:follow-up`),
        threadId: childThreadId,
        messageId: MessageId.make(`message:${prefix}:follow-up`),
        text: "Now take this over and report back.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: mainThreadId,
      });
      const mainRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs.find(
        (run) => run.userMessageId === MessageId.make(`message:${prefix}:follow-up`),
      )!;
      yield* finishRun({
        prefix: `${prefix}:main`,
        childThreadId,
        run: mainRun,
        status: "completed",
      });

      const main = yield* projections.getThreadRecords(mainThreadId, ["messages"]);
      assert.equal(systemReports(main.messages).length, 1);
    }).pipe(Effect.provide(layerTest())),
  );

  it.effect("sends one report when the same end event is delivered twice", () =>
    Effect.gen(function* () {
      const { projections, childThreadId, childRun } = yield* setup("duplicate");
      yield* finishRun({
        prefix: "duplicate",
        childThreadId,
        run: childRun,
        status: "completed",
        times: 2,
      });

      const main = yield* projections.getThreadRecords(mainThreadId, ["messages"]);
      assert.equal(systemReports(main.messages).length, 1);
    }).pipe(Effect.provide(layerTest())),
  );

  it.effect("reports a failed run with its failed state", () =>
    Effect.gen(function* () {
      const { projections, childThreadId, childRun } = yield* setup("failed");
      yield* finishRun({ prefix: "failed", childThreadId, run: childRun, status: "failed" });

      const main = yield* projections.getThreadRecords(mainThreadId, ["messages"]);
      const [report] = systemReports(main.messages);
      assert.include(report?.text ?? "", "End state: failed");
      assert.equal(report?.notification?.outcome, "failed");
    }).pipe(Effect.provide(layerTest())),
  );

  it.effect("still reports for legacy child threads tagged with bot:", () =>
    Effect.gen(function* () {
      const { projections, childThreadId, childRun } = yield* setup("legacy", {
        childTags: [botThreadTag(botId)],
      });
      yield* addAssistantAnswer("legacy", childThreadId, childRun, "Legacy worker finished.");
      yield* finishRun({ prefix: "legacy", childThreadId, run: childRun, status: "completed" });

      const main = yield* projections.getThreadRecords(mainThreadId, ["messages"]);
      const [report] = systemReports(main.messages);
      assert.include(report?.text ?? "", "Legacy worker finished.");
    }).pipe(Effect.provide(layerTest())),
  );

  it.effect("coalesces consecutive queued incoming agent reports into one run on dequeue", () =>
    Effect.gen(function* () {
      const { orchestrator, projections } = yield* setup("batch");
      const childTwo = ThreadId.make("thread:bot-child:batch-2");
      const childThree = ThreadId.make("thread:bot-child:batch-3");
      yield* createThread({ prefix: "batch-2", threadId: childTwo });
      yield* createThread({ prefix: "batch-3", threadId: childThree });

      const mainBefore = yield* projections.getThreadRecords(mainThreadId, ["runs"]);
      const activeMainRun = mainBefore.runs[0]!;

      for (const [index, senderThreadId, text] of [
        [1, ThreadId.make("thread:bot-child:batch"), "Child 1 finished auth fix."],
        [2, childTwo, "Child 2 finished tests."],
        [3, childThree, "Child 3 updated docs."],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`batch:report:${index}`),
          threadId: mainThreadId,
          messageId: MessageId.make(`message:batch:report:${index}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId,
        });
      }

      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:batch:main-complete"),
        type: "run.updated",
        threadId: mainThreadId,
        runId: activeMainRun.id,
        providerInstanceId: activeMainRun.providerInstanceId,
        occurredAt: now,
        payload: { ...activeMainRun, status: "completed", completedAt: now },
      });

      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("batch:resume"),
        threadId: mainThreadId,
      });

      const mainAfter = yield* projections.getThreadRecords(mainThreadId, [
        "runs",
        "messages",
        "turnItems",
      ]);
      const startingRuns = mainAfter.runs.filter((run) => run.status === "starting");
      const cancelledRuns = mainAfter.runs.filter((run) => run.status === "cancelled");
      assert.equal(startingRuns.length, 1);
      assert.equal(cancelledRuns.length, 2);
      const batchedMessage = mainAfter.messages.find(
        (message) => message.id === startingRuns[0]?.userMessageId,
      );
      assert.include(batchedMessage?.text ?? "", "Child 1 finished auth fix.");
      assert.include(batchedMessage?.text ?? "", "Child 2 finished tests.");
      assert.include(batchedMessage?.text ?? "", "Child 3 updated docs.");
      const batchedTurnItems = mainAfter.turnItems.filter(
        (item) => item.type === "user_message" && item.runId === startingRuns[0]?.id,
      );
      assert.equal(batchedTurnItems.length, 1);
      assert.include(
        batchedTurnItems[0]?.type === "user_message" ? batchedTurnItems[0].text : "",
        "Child 3 updated docs.",
      );
    }).pipe(Effect.provide(layerTest())),
  );
});
