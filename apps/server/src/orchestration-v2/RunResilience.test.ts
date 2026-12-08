import { assert, describe, it } from "@effect/vitest";
import {
  type Bot,
  BotId,
  botThreadTag,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as BotThreads from "../bots/BotThreads.ts";
import {
  AUTO_RESUME_CONTINUATION_PROMPT,
  buildAutoResumePrompt,
  classifyAutoResumeFailure,
  classifyModelChainFailoverFailure,
} from "./RunResiliencePolicy.ts";
import { makeRunResilienceHandler } from "./RunResilienceService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  advanceZeroProgressTick,
  createZeroProgressWatchdogState,
  isZeroProgressWatchdogPaused,
  recordZeroProgressEvent,
  startZeroProgressWatchdog,
  ZERO_PROGRESS_TIMEOUT_CODE,
} from "./ZeroProgressWatchdog.ts";

const selection = (instanceId: string, model: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model,
});

const failure = (
  overrides: Partial<OrchestrationV2ProviderFailure> = {},
): OrchestrationV2ProviderFailure => ({
  class: "provider_error",
  message: "Provider failed.",
  code: null,
  retryable: true,
  ...overrides,
});

const now = DateTime.makeUnsafe("2026-12-08T10:00:00.000Z");
const threadId = ThreadId.make("thread:resilience-test");
const projectId = ProjectId.make("project:resilience-test");
const providerThreadId = ProviderThreadId.make("provider-thread:resilience-test");
const rootTurnId = ProviderTurnId.make("provider-turn:root");
const driver = ProviderDriverKind.make("codex");

describe("ZeroProgressWatchdog", () => {
  const settings = {
    timeoutMs: 180_000,
    tickMs: 60_000,
    sleepOverrunThresholdMs: 30_000,
  };

  it("ignores lid-close system sleep jumps without deducting timeout budget", () => {
    let state = createZeroProgressWatchdogState(1_000_000);

    // Tick 1: normal 60s wait -> 60s charged.
    let tick = advanceZeroProgressTick(state, 1_060_000, settings);
    assert.equal(tick.outcome, "counting");
    assert.equal(tick.state.stalledMs, 60_000);
    state = tick.state;

    // Tick 2: laptop slept for 2 hours (overrun = 7,140s > 30s) -> 0s charged!
    tick = advanceZeroProgressTick(state, 1_060_000 + 2 * 60 * 60 * 1_000, settings);
    assert.equal(tick.outcome, "sleep_skipped");
    assert.equal(tick.state.stalledMs, 60_000);
    state = tick.state;

    // Tick 3: 60s + 35s overrun (95s total) -> still classified as sleep (> 30s overrun).
    tick = advanceZeroProgressTick(state, state.lastWallClockMs + 95_000, settings);
    assert.equal(tick.outcome, "sleep_skipped");
    assert.equal(tick.state.stalledMs, 60_000);
    state = tick.state;

    // Ticks 4 & 5: two normal 60s ticks reach 180s -> timed out.
    tick = advanceZeroProgressTick(state, state.lastWallClockMs + 60_000, settings);
    assert.equal(tick.outcome, "counting");
    assert.equal(tick.state.stalledMs, 120_000);
    state = tick.state;

    tick = advanceZeroProgressTick(state, state.lastWallClockMs + 60_000, settings);
    assert.equal(tick.outcome, "timed_out");
    assert.isTrue(tick.state.timedOut);
  });

  it("pauses during active tool execution and pending approval/user-input requests", () => {
    let state = createZeroProgressWatchdogState(10_000);

    // Tool starts running -> watchdog pauses.
    const toolItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item:cmd-1"),
      threadId,
      runId: RunId.make("run:1"),
      nodeId: NodeId.make("node:1"),
      providerThreadId,
      providerTurnId: rootTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "Run tests",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "vp test",
    };
    state = recordZeroProgressEvent(
      state,
      { type: "turn_item.updated", driver, turnItem: toolItem },
      20_000,
      rootTurnId,
    );
    assert.isTrue(isZeroProgressWatchdogPaused(state));
    const pausedToolTick = advanceZeroProgressTick(state, 80_000, settings);
    assert.equal(pausedToolTick.outcome, "paused");
    assert.equal(pausedToolTick.state.stalledMs, 0);
    state = pausedToolTick.state;

    // Tool finishes -> watchdog resumes.
    state = recordZeroProgressEvent(
      state,
      {
        type: "turn_item.updated",
        driver,
        turnItem: { ...toolItem, status: "completed", completedAt: now },
      },
      85_000,
      rootTurnId,
    );
    assert.isFalse(isZeroProgressWatchdogPaused(state));

    // Pending approval request opens -> watchdog pauses again.
    const pendingRequest: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("req:approval-1"),
      nodeId: NodeId.make("node:1"),
      providerTurnId: rootTurnId,
      nativeRequestRef: null,
      kind: "permission",
      status: "pending",
      responseCapability: { type: "not_resumable", reason: "test" },
      createdAt: now,
      resolvedAt: null,
    };
    state = recordZeroProgressEvent(
      state,
      { type: "runtime_request.updated", driver, threadId, runtimeRequest: pendingRequest },
      90_000,
      rootTurnId,
    );
    assert.isTrue(isZeroProgressWatchdogPaused(state));
    const pausedApprovalTick = advanceZeroProgressTick(state, 150_000, settings);
    assert.equal(pausedApprovalTick.outcome, "paused");
    assert.equal(pausedApprovalTick.state.stalledMs, 0);
    state = pausedApprovalTick.state;

    // Approval resolves -> watchdog counts normally again.
    state = recordZeroProgressEvent(
      state,
      {
        type: "runtime_request.updated",
        driver,
        threadId,
        runtimeRequest: { ...pendingRequest, status: "resolved", resolvedAt: now },
      },
      155_000,
      rootTurnId,
    );
    assert.isFalse(isZeroProgressWatchdogPaused(state));
    const countingTick = advanceZeroProgressTick(state, 215_000, settings);
    assert.equal(countingTick.outcome, "counting");
    assert.equal(countingTick.state.stalledMs, 60_000);
  });

  it.effect("tries graceful interrupt first and force-closes session if turn stays wedged", () =>
    Effect.gen(function* () {
      const interrupts = yield* Ref.make(0);
      const forceCloses = yield* Ref.make(0);
      const settled = yield* Ref.make(false);

      const watchdog = yield* startZeroProgressWatchdog({
        threadId,
        runId: RunId.make("run:wedged"),
        providerThreadId,
        settings: {
          timeoutMs: 120_000,
          tickMs: 60_000,
          sleepOverrunThresholdMs: 30_000,
          gracefulInterruptTimeoutMs: 5_000,
        },
        isRootSettled: Ref.get(settled),
        interruptGracefully: Ref.update(interrupts, (count) => count + 1).pipe(Effect.as(true)),
        forceCloseSession: Ref.update(forceCloses, (count) => count + 1),
      });

      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Ref.get(interrupts), 0);
      assert.equal(yield* Ref.get(forceCloses), 0);

      // Second tick hits 120s -> triggers graceful interrupt, then grace period expires -> force close.
      yield* TestClock.adjust("60 seconds");
      yield* TestClock.adjust("6 seconds");
      assert.isTrue(yield* watchdog.didTimeout);
      assert.equal(yield* Ref.get(interrupts), 1);
      assert.equal(yield* Ref.get(forceCloses), 1);
      yield* watchdog.stop;
    }),
  );

  it.effect("skips force-close when graceful interrupt settles the turn in time", () =>
    Effect.gen(function* () {
      const interrupts = yield* Ref.make(0);
      const forceCloses = yield* Ref.make(0);
      const settled = yield* Ref.make(false);

      const watchdog = yield* startZeroProgressWatchdog({
        threadId,
        runId: RunId.make("run:graceful"),
        providerThreadId,
        settings: {
          timeoutMs: 60_000,
          tickMs: 60_000,
          sleepOverrunThresholdMs: 30_000,
          gracefulInterruptTimeoutMs: 5_000,
        },
        isRootSettled: Ref.get(settled),
        interruptGracefully: Ref.update(interrupts, (count) => count + 1).pipe(
          Effect.andThen(Ref.set(settled, true)),
          Effect.as(true),
        ),
        forceCloseSession: Ref.update(forceCloses, (count) => count + 1),
      });

      yield* TestClock.adjust("60 seconds");
      yield* TestClock.adjust("6 seconds");
      assert.isTrue(yield* watchdog.didTimeout);
      assert.equal(yield* Ref.get(interrupts), 1);
      assert.equal(yield* Ref.get(forceCloses), 0);
      yield* watchdog.stop;
    }),
  );
});

describe("RunResiliencePolicy strict whitelist", () => {
  it("accepts only whitelisted failures up to max attempts", () => {
    assert.deepEqual(
      classifyAutoResumeFailure({
        status: "failed",
        failure: failure({ code: ZERO_PROGRESS_TIMEOUT_CODE, message: "Watchdog timed out." }),
        watchdogTimedOut: true,
        userInterrupted: false,
        priorAttempts: 0,
      }),
      { eligible: true, reason: "watchdog_timeout" },
    );

    for (const statusCode of [
      "502 Bad Gateway",
      "503 Service Unavailable",
      "504 Gateway Timeout",
      "529 Overloaded",
    ]) {
      assert.deepEqual(
        classifyAutoResumeFailure({
          status: "failed",
          failure: failure({ message: `Upstream API error: ${statusCode}` }),
          watchdogTimedOut: false,
          userInterrupted: false,
          priorAttempts: 1,
        }),
        { eligible: true, reason: "upstream_transient_http" },
      );
    }

    assert.deepEqual(
      classifyAutoResumeFailure({
        status: "failed",
        failure: failure({
          class: "transport_error",
          message: "Provider event stream ended without a root terminal.",
        }),
        watchdogTimedOut: false,
        userInterrupted: false,
        priorAttempts: 0,
      }),
      { eligible: true, reason: "sse_stream_truncated" },
    );

    // Exhausted attempt budget (2 attempts already used).
    assert.deepEqual(
      classifyAutoResumeFailure({
        status: "failed",
        failure: failure({ message: "HTTP 503 Service Unavailable" }),
        watchdogTimedOut: false,
        userInterrupted: false,
        priorAttempts: 2,
      }),
      { eligible: false, reason: "attempt_limit_reached" },
    );
  });

  it("rejects non-whitelisted errors (400/401/403/429/user cancel/generic)", () => {
    for (const message of [
      "HTTP 400 Bad Request",
      "HTTP 401 Unauthorized",
      "HTTP 403 Forbidden",
      "HTTP 413 Request Entity Too Large",
      "Invalid API key",
    ]) {
      const result = classifyAutoResumeFailure({
        status: "failed",
        failure: failure({ message }),
        watchdogTimedOut: false,
        userInterrupted: false,
        priorAttempts: 0,
      });
      assert.isFalse(result.eligible, `expected rejection for ${message}`);
    }

    assert.deepEqual(
      classifyAutoResumeFailure({
        status: "failed",
        failure: failure({ message: "HTTP 429 Too Many Requests" }),
        watchdogTimedOut: false,
        userInterrupted: false,
        priorAttempts: 0,
      }),
      { eligible: false, reason: "rate_limited_or_quota" },
    );

    assert.deepEqual(
      classifyAutoResumeFailure({
        status: "interrupted",
        failure: null,
        watchdogTimedOut: false,
        userInterrupted: true,
        priorAttempts: 0,
      }),
      { eligible: false, reason: "user_interrupted" },
    );

    assert.deepEqual(
      classifyAutoResumeFailure({
        status: "failed",
        failure: failure({ message: "Something unexpected happened in plugin." }),
        watchdogTimedOut: false,
        userInterrupted: false,
        priorAttempts: 0,
      }),
      { eligible: false, reason: "not_whitelisted" },
    );
  });

  it("classifies recoverable provider failures for runtime modelChain failover", () => {
    assert.equal(
      classifyModelChainFailoverFailure({
        status: "failed",
        failure: failure({ message: "API error 429 rate limit exceeded" }),
        userInterrupted: false,
      }).eligible,
      true,
    );
    assert.equal(
      classifyModelChainFailoverFailure({
        status: "failed",
        failure: failure({ message: "529 overloaded_error" }),
        userInterrupted: false,
      }).eligible,
      true,
    );
    assert.equal(
      classifyModelChainFailoverFailure({
        status: "failed",
        failure: failure({ class: "usage_limit", message: "Quota exhausted" }),
        userInterrupted: false,
      }).eligible,
      true,
    );
    assert.equal(
      classifyModelChainFailoverFailure({
        status: "failed",
        failure: failure({ message: "HTTP 502 Bad Gateway" }),
        userInterrupted: false,
      }).eligible,
      true,
    );
    assert.equal(
      classifyModelChainFailoverFailure({
        status: "failed",
        failure: failure({ message: "HTTP 401 Unauthorized" }),
        userInterrupted: false,
      }).eligible,
      false,
    );
    assert.equal(
      classifyModelChainFailoverFailure({
        status: "failed",
        failure: failure({ message: "HTTP 429 rate limit" }),
        userInterrupted: true,
      }).eligible,
      false,
    );
  });

  it("never replays original user prompt when partial assistant output or tool calls exist", () => {
    const prompt = buildAutoResumePrompt({ hasPartialOutputOrToolCalls: true });
    assert.equal(prompt, AUTO_RESUME_CONTINUATION_PROMPT);
  });
});

describe("RunResilienceService", () => {
  const makeFixture = (options: {
    readonly bot?: Bot;
    readonly unavailableKeys?: ReadonlySet<string>;
    readonly runs?: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>;
    readonly pendingRequests?: ReadonlyArray<Pick<OrchestrationV2RuntimeRequest, "status">>;
  }) =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const notices = yield* Ref.make<
        ReadonlyArray<{ readonly key: string; readonly message: string }>
      >([]);
      const tags = options.bot === undefined ? [] : [botThreadTag(options.bot.id)];
      const runsRef = yield* Ref.make(options.runs ?? []);

      const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () =>
          Effect.gen(function* () {
            const runs = yield* Ref.get(runsRef);
            return {
              thread: {
                id: threadId,
                projectId,
                tags,
                archivedAt: null,
                deletedAt: null,
              },
              runs,
              runtimeRequests: options.pendingRequests ?? [],
            } as never;
          }),
        dispatch: (command) =>
          Ref.update(dispatched, (list) => [...list, command]).pipe(Effect.as({} as never)),
      });

      const botThreadsLayer = Layer.succeed(
        BotThreads.BotThreads,
        BotThreads.BotThreads.of({
          get: (botId) => Effect.succeed(options.bot?.id === botId ? options.bot : null),
          pickModel: ({ chain, fallback }) =>
            Effect.succeed(
              BotThreads.pickFromChain(
                chain,
                fallback ?? selection("codex", "gpt-5.4"),
                () => null,
              ),
            ),
          pickNextModel: ({ chain, current, triedKeys }) =>
            Effect.succeed(
              BotThreads.pickNextFromChain(chain, current, triedKeys, (entry) =>
                options.unavailableKeys?.has(BotThreads.modelSelectionKey(entry))
                  ? `${entry.model} unavailable`
                  : null,
              ),
            ),
          postNotice: ({ key, message }) =>
            Ref.update(notices, (list) => [...list, { key, message }]),
        }),
      );

      const handler = yield* makeRunResilienceHandler().pipe(
        Effect.provide(Layer.merge(threadManagementLayer, botThreadsLayer)),
      );
      return { handler, dispatched, notices, runsRef };
    });

  it.effect(
    "auto-fails over along bot modelChain on 429 and stops after exhausting each node once",
    () =>
      Effect.gen(function* () {
        const modelA = selection("claude", "claude-opus-4-6");
        const modelB = selection("codex", "gpt-5.4");
        const modelC = selection("antigravity", "gemini-3-pro");
        const bot: Bot = {
          id: BotId.make("55555555-5555-4555-8555-555555555555"),
          displayName: "Scout",
          avatar: { kind: "emoji", emoji: "🦊", color: "#123456" },
          persona: "",
          rules: "",
          mainThreadId: threadId,
          modelChain: [modelA, modelB, modelC],
          primary: false,
          private: false,
          capabilities: {
            skills: "inherit",
            mcp: "inherit",
            tools: "inherit",
            skillAllow: [],
            mcpAllow: [],
            toolAllow: [],
          },
          toolPermissions: {},
          createdAt: "2026-12-08T00:00:00.000Z",
          updatedAt: "2026-12-08T00:00:00.000Z",
        };
        const run1 = RunId.make("run:1");
        const run2 = RunId.make("run:2");
        const run3 = RunId.make("run:3");
        const { handler, dispatched, notices, runsRef } = yield* makeFixture({
          bot,
          runs: [{ id: run1, status: "failed" }],
        });

        // Model A hits 429 -> switches to model B with handoff dispatch and notice.
        const firstAction = yield* handler({
          type: "run.terminal",
          threadId,
          runId: run1,
          status: "failed",
          modelSelection: modelA,
          failure: failure({ message: "HTTP 429 Too Many Requests" }),
          watchdogTimedOut: false,
          userInterrupted: false,
          hasPartialOutputOrToolCalls: true,
        });
        assert.equal(firstAction, "model_failover");

        // Model B hits 529 -> switches to model C.
        yield* Ref.set(runsRef, [
          { id: run1, status: "failed" },
          { id: run2, status: "failed" },
        ]);
        const secondAction = yield* handler({
          type: "run.terminal",
          threadId,
          runId: run2,
          status: "failed",
          modelSelection: modelB,
          failure: failure({ message: "HTTP 529 overloaded_error" }),
          watchdogTimedOut: false,
          userInterrupted: false,
          hasPartialOutputOrToolCalls: false,
        });
        assert.equal(secondAction, "model_failover");

        // Model C hits 429 -> chain exhausted (no loop back to A or B!).
        yield* Ref.set(runsRef, [
          { id: run1, status: "failed" },
          { id: run2, status: "failed" },
          { id: run3, status: "failed" },
        ]);
        const thirdAction = yield* handler({
          type: "run.terminal",
          threadId,
          runId: run3,
          status: "failed",
          modelSelection: modelC,
          failure: failure({ message: "HTTP 429 rate_limit_exceeded" }),
          watchdogTimedOut: false,
          userInterrupted: false,
          hasPartialOutputOrToolCalls: false,
        });
        assert.equal(thirdAction, "ignored");

        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 2);
        assert.equal(commands[0]?.type, "message.dispatch");
        assert.equal(commands[1]?.type, "message.dispatch");
        if (commands[0]?.type === "message.dispatch" && commands[1]?.type === "message.dispatch") {
          assert.deepEqual(commands[0].modelSelection, modelB);
          assert.equal(commands[0].text, AUTO_RESUME_CONTINUATION_PROMPT);
          assert.deepEqual(commands[1].modelSelection, modelC);
        }
        const postedNotices = yield* Ref.get(notices);
        assert.equal(postedNotices.length, 2);
        assert.include(postedNotices[0]?.message, "claude-opus-4-6");
        assert.include(postedNotices[0]?.message, "gpt-5.4");
        assert.include(postedNotices[1]?.message, "gemini-3-pro");
      }),
  );

  it.effect(
    "auto-resumes whitelisted SSE truncation max 2 times with internal continuation prompt and rejects 401/user cancel",
    () =>
      Effect.gen(function* () {
        const run1 = RunId.make("run:sse-1");
        const run2 = RunId.make("run:sse-2");
        const run3 = RunId.make("run:sse-3");
        const run4 = RunId.make("run:auth-4");
        const { handler, dispatched, runsRef } = yield* makeFixture({
          runs: [{ id: run1, status: "failed" }],
        });

        const first = yield* handler({
          type: "run.terminal",
          threadId,
          runId: run1,
          status: "failed",
          modelSelection: selection("claude", "claude-sonnet-4-6"),
          failure: failure({
            class: "transport_error",
            message: "Provider event stream ended without a root terminal.",
          }),
          watchdogTimedOut: false,
          userInterrupted: false,
          hasPartialOutputOrToolCalls: true,
        });
        assert.equal(first, "auto_resumed");

        yield* Ref.set(runsRef, [{ id: run2, status: "failed" }]);
        const second = yield* handler({
          type: "run.terminal",
          threadId,
          runId: run2,
          status: "failed",
          modelSelection: selection("claude", "claude-sonnet-4-6"),
          failure: failure({ message: "HTTP 503 Service Unavailable" }),
          watchdogTimedOut: false,
          userInterrupted: false,
          hasPartialOutputOrToolCalls: true,
        });
        assert.equal(second, "auto_resumed");

        // 3rd attempt blocked by max 2 limit.
        yield* Ref.set(runsRef, [{ id: run3, status: "failed" }]);
        const third = yield* handler({
          type: "run.terminal",
          threadId,
          runId: run3,
          status: "failed",
          modelSelection: selection("claude", "claude-sonnet-4-6"),
          failure: failure({ message: "HTTP 503 Service Unavailable" }),
          watchdogTimedOut: false,
          userInterrupted: false,
          hasPartialOutputOrToolCalls: true,
        });
        assert.equal(third, "ignored");

        // New user turn resets counter; 401 error is still strictly rejected.
        assert.equal(
          yield* handler({
            type: "run.started",
            threadId,
            runId: run4,
            createdBy: "user",
          }),
          "reset",
        );
        yield* Ref.set(runsRef, [{ id: run4, status: "failed" }]);
        const authRejected = yield* handler({
          type: "run.terminal",
          threadId,
          runId: run4,
          status: "failed",
          modelSelection: selection("claude", "claude-sonnet-4-6"),
          failure: failure({ message: "HTTP 401 Unauthorized" }),
          watchdogTimedOut: false,
          userInterrupted: false,
          hasPartialOutputOrToolCalls: false,
        });
        assert.equal(authRejected, "ignored");

        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 2);
        for (const command of commands) {
          assert.equal(command.type, "message.dispatch");
          if (command.type === "message.dispatch") {
            assert.equal(command.text, AUTO_RESUME_CONTINUATION_PROMPT);
            assert.equal(command.createdBy, "agent");
            assert.equal(command.creationSource, "server");
          }
        }
      }),
  );
});
