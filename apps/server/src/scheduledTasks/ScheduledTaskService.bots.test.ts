import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  type Bot,
  BotId,
  botThreadTag,
  EnvironmentId,
  type MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  ProviderInstanceId,
  RunId,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as BotThreads from "../bots/BotThreads.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const BOT_ID = BotId.make("6f1c2a52-4c4e-4d8e-9a43-1b2f9d1c0a01");
const OTHER_BOT_ID = BotId.make("0e7f9c3d-2b1a-4f5e-8d6c-7a9b0c1d2e03");
const MAIN_THREAD_ID = ThreadId.make("thread:bot-main");

const bot = (id: BotId, modelChain: Bot["modelChain"] = []): Bot => ({
  id,
  displayName: "Scout",
  avatar: { kind: "emoji", emoji: "🤖", color: "#6366f1" },
  persona: "",
  rules: "",
  modelChain,
  primary: false,
  private: false,
  mainThreadId: MAIN_THREAD_ID,
  capabilities: {
    skills: "inherit",
    mcp: "inherit",
    tools: "inherit",
    skillAllow: [],
    mcpAllow: [],
    toolAllow: [],
  },
  toolPermissions: {},
  createdAt: "2026-12-03T00:00:00.000Z",
  updatedAt: "2026-12-03T00:00:00.000Z",
});

const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const taskInput = (id: string, overrides: Record<string, unknown> = {}) =>
  decodeInput({
    id: `scheduled-task:${id}`,
    title: "Check the build",
    prompt: "Check the build.",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: "project-bots",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    botId: BOT_ID,
    ...overrides,
  });

interface Notice {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly message: string;
}

/** Chain entries on these instances are unavailable. */
const MISSING_INSTANCES: ReadonlySet<string> = new Set(["gone"]);

/** Builds the service over whatever database the caller provides, so a test can restart it. */
const withServiceOn = <A, E>(
  body: (input: {
    readonly service: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly notices: Ref.Ref<ReadonlyArray<Notice>>;
    readonly runDue: Effect.Effect<void>;
  }) => Effect.Effect<A, E>,
  dependencies: {
    readonly bots: ReadonlyArray<Bot>;
    readonly launch?: ThreadLaunchService.ThreadLaunchService["Service"]["launch"];
    readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
    readonly perBotPerHour?: number;
    readonly gate?: ScheduledTaskService.ScheduledTaskRunGate["Service"];
  },
) =>
  Effect.gen(function* () {
    const notices = yield* Ref.make<ReadonlyArray<Notice>>([]);
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(Scheduler.Scheduler)({
            register: (name, work) =>
              name !== "scheduled-tasks"
                ? Effect.void
                : Effect.context<Effect.Services<typeof work>>().pipe(
                    Effect.flatMap((context) =>
                      Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                    ),
                  ),
          }),
          dependencies.gate === undefined
            ? Layer.empty
            : Layer.succeed(ScheduledTaskService.ScheduledTaskRunGate, dependencies.gate),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: dependencies.launch ?? (() => Effect.die("synthetic dispatch failure")),
            isNonGitProject: () => Effect.succeed(false),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)(dependencies.threads ?? {}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.succeed(
            BotThreads.BotThreads,
            BotThreads.BotThreads.of({
              get: (id) =>
                Effect.succeed(dependencies.bots.find((entry) => entry.id === id) ?? null),
              pickModel: ({ chain, fallback }) =>
                Effect.succeed(
                  BotThreads.pickFromChain(chain, fallback!, (selection) =>
                    MISSING_INSTANCES.has(selection.instanceId)
                      ? `provider instance ${selection.instanceId} does not exist`
                      : null,
                  ),
                ),
              postNotice: ({ threadId, title, message }) =>
                Ref.update(notices, (all) => [...all, { threadId, title, message }]),
            }),
          ),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* body({
        service,
        notices,
        runDue: Effect.flatten(Ref.get(runDueWork)),
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(ScheduledTaskService.ScheduledTaskRunLimits, {
        perTaskPerHour: 200,
        perBotPerHour: dependencies.perBotPerHour ?? 100,
        globalPerHour: 300,
      }),
    );
  });

const withService = <A, E>(...args: Parameters<typeof withServiceOn<A, E>>) =>
  withServiceOn(...args).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect(
  "a bot's new-thread run takes its tag and first available model, and notes the skip",
  () =>
    Effect.gen(function* () {
      const launches = yield* Ref.make<ReadonlyArray<ThreadLaunchService.ThreadLaunchInput>>([]);
      const chain = [
        { instanceId: ProviderInstanceId.make("gone"), model: "retired" },
        { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-5-5" },
      ];
      yield* withService(
        ({ service, notices }) =>
          Effect.gen(function* () {
            const { task } = yield* service.upsert(yield* taskInput("new-thread"));
            expect(task.botId).toBe(BOT_ID);
            yield* service.runNow({ id: task.id });
            const [launch] = yield* Ref.get(launches);
            expect(launch?.tags).toEqual([botThreadTag(BOT_ID)]);
            expect(launch?.modelSelection).toEqual(chain[1]);
            expect(yield* Ref.get(notices)).toEqual([
              {
                threadId: "thread:bot-run",
                title: "Model fallback",
                message:
                  "Skipped retired (gone): provider instance gone does not exist.\nUsing claude-haiku-5-5 (claudeAgent).",
              },
            ]);
          }),
        {
          bots: [bot(BOT_ID, chain)],
          launch: (input) =>
            Ref.update(launches, (all) => [...all, input]).pipe(
              Effect.as({ threadId: ThreadId.make("thread:bot-run") } as never),
            ),
        },
      );
    }),
);

it.effect("a bot's continue task without a thread runs in the bot's main thread", () =>
  Effect.gen(function* () {
    const sentTo = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(
            yield* taskInput("continue", { threadMode: "continue" }),
          );
          expect(task.threadId).toBeNull();
          const { threadId } = yield* service.runNow({ id: task.id });
          expect(threadId).toBe(MAIN_THREAD_ID);
          expect(yield* Ref.get(sentTo)).toEqual([MAIN_THREAD_ID]);
        }),
      {
        bots: [bot(BOT_ID)],
        threads: {
          sendToThread: (input) =>
            Ref.update(sentTo, (all) => [...all, input.threadId]).pipe(
              Effect.as({ run: { id: "run:main", status: "queued" } } as never),
            ),
        },
      },
    );
  }),
);

it.effect("a bot that runs on another computer now keeps its tasks here off", () => {
  const bots: Array<Bot> = [bot(BOT_ID)];
  return Effect.gen(function* () {
    const sentTo = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(
            yield* taskInput("moved", { threadMode: "continue" }),
          );
          bots[0] = {
            ...bot(BOT_ID),
            home: {
              state: "moved",
              moveId: "bot-move-1",
              environmentId: EnvironmentId.make("env-mini"),
              label: "mini",
              since: "2026-12-07T00:00:00.000Z",
            },
          };
          yield* Effect.exit(service.runNow({ id: task.id }));
          expect(yield* Ref.get(sentTo)).toEqual([]);
          // Pausing stays possible: the move itself pauses them.
          yield* service.setEnabled({ id: task.id, enabled: false });
          const enabling = yield* service
            .setEnabled({ id: task.id, enabled: true })
            .pipe(Effect.flip);
          expect(enabling.message).toBe("Scout runs on mini now, so its tasks run there.");
          const saving = yield* service
            .upsert(yield* taskInput("moved", { threadMode: "continue" }))
            .pipe(Effect.flip);
          expect(saving.message).toBe("Scout runs on mini now, so its tasks run there.");
          const creating = yield* service.upsert(yield* taskInput("new")).pipe(Effect.flip);
          expect(creating.message).toBe("Scout runs on mini now, so its tasks run there.");
          expect((yield* service.list()).tasks.map((entry) => entry.enabled)).toEqual([false]);
        }),
      {
        bots,
        threads: {
          sendToThread: (input) =>
            Ref.update(sentTo, (all) => [...all, input.threadId]).pipe(
              Effect.as({ run: { id: "run:main", status: "queued" } } as never),
            ),
        },
      },
    );
  });
});

it.effect("an edit keeps the task's bot unless it names another or none", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.upsert(yield* taskInput("owned"));
        const kept = yield* service.upsert(yield* taskInput("owned", { botId: undefined }));
        expect(kept.task.botId).toBe(BOT_ID);
        const moved = yield* service.upsert(yield* taskInput("owned", { botId: OTHER_BOT_ID }));
        expect(moved.task.botId).toBe(OTHER_BOT_ID);
        const cleared = yield* service.upsert(yield* taskInput("owned", { botId: null }));
        expect(cleared.task.botId).toBeUndefined();
        expect(cleared.task.workspaceStrategy).toEqual({ type: "root" });
      }),
    { bots: [] },
  ),
);

it.effect("pausing a bot's task explains why in the bot's main thread", () =>
  withService(
    ({ service, notices }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(yield* taskInput("failing"));
        for (
          let attempt = 0;
          attempt < ScheduledTaskService.MAX_CONSECUTIVE_FAILED_RUNS;
          attempt++
        ) {
          yield* service.runNow({ id: task.id });
        }
        expect((yield* service.list()).tasks[0]?.enabled).toBe(false);
        expect(yield* Ref.get(notices)).toEqual([
          {
            threadId: MAIN_THREAD_ID,
            title: "Scheduled task paused",
            message: `"Check the build" is paused. Paused after ${ScheduledTaskService.MAX_CONSECUTIVE_FAILED_RUNS} failed runs in a row. Last error: synthetic dispatch failure`,
          },
        ]);
      }),
    { bots: [bot(BOT_ID)] },
  ),
);

it.effect("one bot's tasks share an hourly limit that other tasks do not count against", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const first = (yield* service.upsert(yield* taskInput("first"))).task;
          const second = (yield* service.upsert(yield* taskInput("second"))).task;
          const unowned = (yield* service.upsert(yield* taskInput("unowned", { botId: null })))
            .task;
          const other = (yield* service.upsert(yield* taskInput("other", { botId: OTHER_BOT_ID })))
            .task;
          yield* service.runNow({ id: first.id });
          yield* service.runNow({ id: second.id });
          const over = yield* service.runNow({ id: second.id }).pipe(Effect.flip);
          expect(over.message).toBe("This bot's tasks reached their limit of 2 runs an hour.");
          yield* service.runNow({ id: unowned.id });
          yield* service.runNow({ id: other.id });
          yield* TestClock.adjust("1 hour");
          yield* service.runNow({ id: first.id });
        }),
      {
        bots: [bot(BOT_ID), bot(OTHER_BOT_ID)],
        perBotPerHour: 2,
        launch: () => Effect.succeed({ threadId: ThreadId.make("thread:bot-run") } as never),
      },
    );
  }),
);

it.effect("a run gate skips a due occurrence to the next one, and a manual run ignores it", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const launches = yield* Ref.make(0);
    yield* withService(
      ({ service, runDue }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(yield* taskInput("gated"));
          yield* TestClock.adjust("1 minute");
          yield* runDue;
          expect(yield* Ref.get(launches)).toBe(0);
          const [skipped] = (yield* service.list()).tasks;
          expect(skipped?.runCount).toBe(0);
          expect(skipped?.nextRunAt).toBe("2026-07-01T09:02:00.000Z");

          yield* service.runNow({ id: task.id });
          expect(yield* Ref.get(launches)).toBe(1);
        }),
      {
        bots: [bot(BOT_ID)],
        launch: () =>
          Ref.update(launches, (count) => count + 1).pipe(
            Effect.as({ threadId: ThreadId.make("thread:bot-run") } as never),
          ),
        gate: {
          skipReason: () => Effect.succeed("Nothing to do."),
          prompt: (task) => Effect.succeed(task.prompt),
          runSucceeded: () => Effect.void,
        },
      },
    );
  }),
);

/**
 * Runs a task once, ends its run quietly, then lets the run complete; returns the commands sent.
 * With `restart`, the server stops before the run ends and a fresh one settles it.
 */
const runQuietly = (threadMode: "new_thread" | "continue", restart = false) =>
  Effect.gen(function* () {
    const runId = RunId.make("run:quiet");
    const sentMessage = yield* Ref.make<MessageId | null>(null);
    const snoozedUntil = yield* Ref.make<DateTime.Utc | null>(null);
    // Stands in for the command receipt store, which outlives the service.
    const receipts = yield* Ref.make<ReadonlySet<string>>(new Set());
    const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand["type"]>>([]);
    const runEnds = yield* Deferred.make<void>();
    const settled = yield* Deferred.make<void>();
    const dependencies: Parameters<typeof withServiceOn>[1] = {
      bots: [bot(BOT_ID)],
      launch: (input) =>
        Ref.set(sentMessage, input.initialMessage?.messageId ?? null).pipe(
          Effect.as({ threadId: ThreadId.make("thread:bot-run") } as never),
        ),
      threads: {
        sendToThread: (input) =>
          Ref.set(sentMessage, input.messageId).pipe(
            Effect.as({ run: { id: runId, status: "queued" } } as never),
          ),
        getThreadShell: (threadId) =>
          Ref.get(snoozedUntil).pipe(
            Effect.map(
              (until) =>
                ({ id: threadId, projectId: "project-bots", snoozedUntil: until }) as never,
            ),
          ),
        getProjectThreadRecords: () =>
          Ref.get(sentMessage).pipe(
            Effect.map(
              (messageId) =>
                ({
                  runs: [{ id: runId, status: "running", userMessageId: messageId }],
                  messages: [{ id: messageId, scheduledTaskId: "scheduled-task:any" }],
                  turnItems: [],
                }) as never,
            ),
          ),
        waitForThread: () =>
          Deferred.await(runEnds).pipe(
            Effect.as({ run: { id: runId, status: "completed" }, timedOut: false } as never),
          ),
        hasReceipt: (commandId) => Ref.get(receipts).pipe(Effect.map((all) => all.has(commandId))),
        dispatch: (command) =>
          Effect.gen(function* () {
            yield* Ref.update(commands, (all) => [...all, command.type]);
            yield* Ref.update(receipts, (all) => new Set(all).add(command.commandId));
            if (command.type === "thread.snooze") {
              yield* Ref.set(snoozedUntil, DateTime.makeUnsafe(command.snoozedUntil));
            }
            if (command.type === "thread.archive" || command.type === "thread.unsnooze") {
              yield* Deferred.succeed(settled, undefined);
            }
            return {} as never;
          }),
      },
    };
    const startQuietRun = ({
      service,
    }: {
      readonly service: ScheduledTaskService.ScheduledTaskService["Service"];
    }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* taskInput(`quiet-${threadMode}`, { threadMode }),
        );
        const { threadId } = yield* service.runNow({ id: task.id });
        yield* service.endRunQuietly({ threadId: threadId!, runId });
        expect(yield* Ref.get(commands)).toEqual(["thread.snooze"]);
      });
    const endRun = Deferred.succeed(runEnds, undefined).pipe(
      Effect.andThen(Deferred.await(settled)),
    );
    yield* restart
      ? Effect.gen(function* () {
          yield* withServiceOn(startQuietRun, dependencies);
          yield* withServiceOn(() => endRun, dependencies);
        }).pipe(Effect.provide(SqlitePersistence.layerMemory))
      : withService((input) => startQuietRun(input).pipe(Effect.andThen(endRun)), dependencies);
    return yield* Ref.get(commands);
  });

it.effect.each([false, true])(
  "a quiet run stays snoozed while it runs, then its own new thread is archived (restart: %s)",
  (restart) =>
    Effect.gen(function* () {
      expect(yield* runQuietly("new_thread", restart)).toEqual(["thread.snooze", "thread.archive"]);
    }),
);

it.effect.each([false, true])(
  "a quiet run in a bound thread wakes that thread when it ends (restart: %s)",
  (restart) =>
    Effect.gen(function* () {
      expect(yield* runQuietly("continue", restart)).toEqual(["thread.snooze", "thread.unsnooze"]);
    }),
);

it.effect("only a run a task started can end quietly", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        const refused = yield* service
          .endRunQuietly({
            threadId: ThreadId.make("thread:owner"),
            runId: RunId.make("run:owner"),
          })
          .pipe(Effect.flip);
        expect(refused.message).toContain("Only a run that a scheduled task or webhook started");
      }),
    {
      bots: [bot(BOT_ID)],
      threads: {
        getThreadShell: (threadId) =>
          Effect.succeed({ id: threadId, projectId: "project-bots" } as never),
        getProjectThreadRecords: () =>
          Effect.succeed({
            runs: [{ id: "run:owner", status: "running", userMessageId: "message:owner" }],
            messages: [{ id: "message:owner" }],
          } as never),
      },
    },
  ),
);

/** The bot's main thread, holding one earlier run per entry; sends record the sending task. */
const mainThreadWith = (
  history: ReadonlyArray<{
    readonly status: OrchestrationV2Run["status"];
    readonly at: string;
    readonly scheduledTaskId?: string;
  }>,
  sent: Ref.Ref<ReadonlyArray<string | undefined>>,
): Partial<ThreadManagementService.ThreadManagementService["Service"]> => {
  const runs = history.map(({ status, at }, index) => ({
    id: `run:${index}`,
    status,
    userMessageId: `message:${index}`,
    requestedAt: DateTime.makeUnsafe(at),
    completedAt: status === "running" ? null : DateTime.makeUnsafe(at),
  }));
  const messages = history.map(({ scheduledTaskId }, index) => ({
    id: `message:${index}`,
    role: "user",
    createdBy: "user",
    ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
  }));
  return {
    // The service reads runs unfiltered, then only the messages it names.
    getThreadRecords: (_threadId, _fields, filter) => {
      const ids = filter?.messageIds;
      return Effect.succeed(
        (ids === undefined
          ? { runs }
          : {
              messages: messages.filter((message) => ids.some((id) => id === message.id)),
            }) as never,
      );
    },
    getThreadShell: (id) =>
      Effect.succeed({ id, projectId: "project-bots", archivedAt: null, deletedAt: null } as never),
    sendToThread: (input) =>
      Ref.update(sent, (all) => [...all, input.scheduledTaskId]).pipe(
        Effect.as({ run: { id: "run:sent", status: "queued" } } as never),
      ),
  };
};

it.effect("a recurring task waits while the user talks in its bot's main thread, then runs", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const sent = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    yield* withService(
      ({ service, runDue }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(
            yield* taskInput("waits", { threadMode: "continue" }),
          );
          yield* TestClock.adjust("1 minute");
          yield* runDue;
          expect(yield* Ref.get(sent)).toEqual([]);
          const [waiting] = (yield* service.list()).tasks;
          expect(waiting).toMatchObject({
            nextRunAt: "2026-07-01T09:02:30.000Z",
            lastRunStatus: task.lastRunStatus,
            runCount: 0,
          });

          // Ten minutes after the user's turn ended.
          yield* TestClock.setTime(Date.parse("2026-07-01T09:10:31.000Z"));
          yield* runDue;
          expect(yield* Ref.get(sent)).toEqual([task.id]);
        }),
      {
        bots: [bot(BOT_ID)],
        threads: mainThreadWith([{ status: "completed", at: "2026-07-01T09:00:30.000Z" }], sent),
      },
    );
  }),
);

it.effect("manual runs, one-time, new-thread and plain tasks do not wait for the user", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const sent = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    const launches = yield* Ref.make(0);
    yield* withService(
      ({ service, runDue }) =>
        Effect.gen(function* () {
          const { task: manual } = yield* service.upsert(
            yield* taskInput("manual", {
              threadMode: "continue",
              schedule: { type: "interval", everyMs: 3_600_000 },
            }),
          );
          yield* service.runNow({ id: manual.id });
          const { task: once } = yield* service.upsert(
            yield* taskInput("once", {
              threadMode: "continue",
              schedule: { type: "once", runAt: "2026-07-01T09:01:00.000Z" },
            }),
          );
          yield* service.upsert(yield* taskInput("new-thread"));
          const { task: plain } = yield* service.upsert(
            yield* taskInput("plain", {
              botId: null,
              threadMode: "continue",
              threadId: "thread:user",
            }),
          );
          yield* TestClock.adjust("1 minute");
          yield* runDue;
          expect([...(yield* Ref.get(sent))].sort()).toEqual([manual.id, once.id, plain.id].sort());
          expect(yield* Ref.get(launches)).toBe(1);
        }),
      {
        bots: [bot(BOT_ID)],
        threads: mainThreadWith([{ status: "running", at: "2026-07-01T09:00:00.000Z" }], sent),
        launch: () =>
          Ref.update(launches, (count) => count + 1).pipe(
            Effect.as({ threadId: ThreadId.make("thread:bot-run") } as never),
          ),
      },
    );
  }),
);

it.effect("a task's own earlier run in the main thread does not make it wait", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const sent = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    yield* withService(
      ({ service, runDue }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(
            yield* taskInput("self", { threadMode: "continue" }),
          );
          yield* TestClock.adjust("1 minute");
          yield* runDue;
          expect(yield* Ref.get(sent)).toEqual([task.id]);
        }),
      {
        bots: [bot(BOT_ID)],
        threads: mainThreadWith(
          [
            {
              status: "completed",
              at: "2026-07-01T09:00:30.000Z",
              scheduledTaskId: "scheduled-task:self",
            },
          ],
          sent,
        ),
      },
    );
  }),
);

it.effect("a zero active window lets a main-thread task run while the user talks", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const sent = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    yield* withService(
      ({ service, runDue }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(
            yield* taskInput("no-wait", { threadMode: "continue" }),
          );
          yield* TestClock.adjust("1 minute");
          yield* runDue;
          expect(yield* Ref.get(sent)).toEqual([task.id]);
        }),
      {
        bots: [bot(BOT_ID)],
        threads: mainThreadWith([{ status: "running", at: "2026-07-01T09:00:30.000Z" }], sent),
      },
    ).pipe(
      Effect.provideService(ScheduledTaskService.ScheduledTaskActiveYield, {
        windowMs: 0,
        retryDelayMs: 90_000,
      }),
    );
  }),
);
