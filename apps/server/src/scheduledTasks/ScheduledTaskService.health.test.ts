import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { type MessageId, ScheduledTaskUpsertInput } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);
const taskInput = (id: string, schedule: unknown = { type: "interval", everyMs: 60_000 }) =>
  decodeInput({
    id: `scheduled-task:${id}`,
    title: "Check the build",
    prompt: "Check the build.",
    enabled: true,
    schedule,
    projectId: "project-health",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });

/** Builds the service with the scheduler's poll pass captured, so a test runs each due pass. */
const withService = <A, E>(
  body: (input: {
    readonly service: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly runDue: Effect.Effect<void>;
  }) => Effect.Effect<A, E>,
  dependencies: {
    readonly launch?: ThreadLaunchService.ThreadLaunchService["Service"]["launch"];
    readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
    readonly limits?: { readonly perTaskPerHour: number; readonly globalPerHour: number };
  } = {},
) =>
  Effect.gen(function* () {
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
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* body({ service, runDue: Effect.flatten(Ref.get(runDueWork)) });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(ScheduledTaskService.ScheduledTaskRunLimits, {
        perBotPerHour: 100,
        ...(dependencies.limits ?? { perTaskPerHour: 200, globalPerHour: 300 }),
      }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const PAUSED_AFTER_FAILURES = `Paused after ${ScheduledTaskService.MAX_CONSECUTIVE_FAILED_RUNS} failed runs in a row. Last error: synthetic dispatch failure`;

it.effect("pauses a task after three failed runs in a row until it is resumed", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    yield* withService(({ service, runDue }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(yield* taskInput("failing"));
        for (
          let attempt = 1;
          attempt < ScheduledTaskService.MAX_CONSECUTIVE_FAILED_RUNS;
          attempt++
        ) {
          yield* TestClock.adjust("61 seconds");
          yield* runDue;
          const [running] = (yield* service.list()).tasks;
          expect(running).toMatchObject({ enabled: true, runCount: attempt });
        }
        yield* TestClock.adjust("61 seconds");
        yield* runDue;
        const [paused] = (yield* service.list()).tasks;
        expect(paused).toMatchObject({
          enabled: false,
          nextRunAt: null,
          lastRunStatus: "failed",
          lastRunError: PAUSED_AFTER_FAILURES,
          runCount: 3,
        });

        // Later passes leave the paused task alone.
        yield* TestClock.adjust("10 minutes");
        yield* runDue;
        expect((yield* service.list()).tasks[0]?.runCount).toBe(3);

        // Resuming starts a new count: two more failures do not pause it again.
        yield* service.setEnabled({ id: task.id, enabled: true });
        yield* service.runNow({ id: task.id });
        const [resumed] = (yield* service.list()).tasks;
        expect(resumed).toMatchObject({
          enabled: true,
          lastRunError: "synthetic dispatch failure",
        });
        yield* service.runNow({ id: task.id });
        expect((yield* service.list()).tasks[0]?.enabled).toBe(true);
        yield* service.runNow({ id: task.id });
        expect((yield* service.list()).tasks[0]?.lastRunError).toBe(PAUSED_AFTER_FAILURES);
      }),
    );
  }),
);

/** Runs `work`, then waits until a span of that name, which `work` may fork, ends. */
const waitForSpan = <A, E, R>(work: Effect.Effect<A, E, R>, name: string) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === name) Deferred.doneUnsafe(done, Effect.void);
        };
        return span;
      },
    });
    const result = yield* work.pipe(Effect.withTracer(tracer));
    yield* Deferred.await(done);
    return result;
  });

it.effect("counts provider failures after dispatch, and a completed run clears the count", () =>
  Effect.gen(function* () {
    const outcomes = yield* Ref.make<ReadonlyArray<"failed" | "completed">>([
      "failed",
      "completed",
      "failed",
      "failed",
      "failed",
    ]);
    const lastMessage = yield* Ref.make<MessageId | null>(null);
    const run = (status: "failed" | "completed", userMessageId: MessageId | null) =>
      ({ id: `run:${userMessageId}`, status, userMessageId, rootNodeId: "node:root" }) as never;
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(yield* taskInput("provider"));
          const runAndRecord = waitForSpan(
            service.runNow({ id: task.id }),
            "ScheduledTaskService.recordRunOutcome",
          );
          for (let index = 0; index < 4; index++) yield* runAndRecord;
          expect((yield* service.list()).tasks[0]).toMatchObject({
            enabled: true,
            lastRunError: "The run failed.",
          });
          yield* runAndRecord;
          expect((yield* service.list()).tasks[0]).toMatchObject({
            enabled: false,
            nextRunAt: null,
            lastRunError: `Paused after ${ScheduledTaskService.MAX_CONSECUTIVE_FAILED_RUNS} failed runs in a row. Last error: The run failed.`,
          });
        }),
      {
        launch: (input) =>
          Ref.set(lastMessage, input.initialMessage?.messageId ?? null).pipe(
            Effect.as({ threadId: "thread:provider" } as never),
          ),
        threads: {
          getThreadShell: () => Effect.succeed({ projectId: "project-health" } as never),
          getProjectThreadRecords: (_thread, fields) =>
            Ref.get(lastMessage).pipe(
              Effect.map((messageId) =>
                fields.some((field) => field === "runs")
                  ? ({ runs: [run("failed", messageId)] } as never)
                  : ({
                      turnItems: [],
                      messages: [{ id: messageId, runId: `run:${messageId}` }],
                    } as never),
              ),
            ),
          waitForThread: () =>
            Effect.all([
              Ref.modify(outcomes, ([next = "failed", ...rest]) => [next, rest] as const),
              Ref.get(lastMessage),
            ]).pipe(
              Effect.map(([status, messageId]) => ({ run: run(status, messageId) }) as never),
            ),
        },
      },
    );
  }),
);

it.effect("defers scheduled runs over the hourly limit, backing off to 15 minutes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    yield* withService(
      ({ service, runDue }) =>
        Effect.gen(function* () {
          yield* service.upsert(yield* taskInput("capped"));
          yield* TestClock.adjust("61 seconds");
          yield* runDue;
          const firstRunAt = Date.parse((yield* service.list()).tasks[0]!.lastRunAt!);
          const delays: Array<number> = [];
          let task = (yield* service.list()).tasks[0]!;
          while (task.runCount === 1) {
            const dueAt = Date.parse(task.nextRunAt!);
            yield* TestClock.setTime(dueAt);
            yield* runDue;
            task = (yield* service.list()).tasks[0]!;
            if (task.runCount === 1) {
              delays.push((Date.parse(task.nextRunAt!) - dueAt) / 60_000);
              expect(task.lastRunError).toBe("This task reached its limit of 1 runs an hour.");
            }
          }
          expect(delays).toEqual([1, 2, 4, 8, 15, 15, 15]);
          expect(Date.parse(task.lastRunAt!) - firstRunAt).toBeGreaterThanOrEqual(60 * 60_000);
        }),
      { limits: { perTaskPerHour: 1, globalPerHour: 300 } },
    );
  }),
);

it.effect("refuses manual runs over the task's or the server's hourly limit", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const first = (yield* service.upsert(yield* taskInput("first"))).task;
          const second = (yield* service.upsert(yield* taskInput("second"))).task;
          const third = (yield* service.upsert(yield* taskInput("third"))).task;
          yield* service.runNow({ id: first.id });
          yield* service.runNow({ id: first.id });
          const overTask = yield* service.runNow({ id: first.id }).pipe(Effect.flip);
          expect(overTask.message).toBe("This task reached its limit of 2 runs an hour.");
          yield* service.runNow({ id: second.id });
          const overServer = yield* service.runNow({ id: third.id }).pipe(Effect.flip);
          expect(overServer.message).toBe(
            "Schedule tasks reached the server's limit of 3 runs an hour.",
          );
          yield* TestClock.adjust("1 hour");
          yield* service.runNow({ id: third.id });
        }),
      { limits: { perTaskPerHour: 2, globalPerHour: 3 } },
    );
  }),
);
