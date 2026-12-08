import {
  botIdFromThreadTags,
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import * as BotThreads from "../bots/BotThreads.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import {
  buildAutoResumePrompt,
  classifyAutoResumeFailure,
  classifyModelChainFailoverFailure,
  MAX_AUTO_RESUME_ATTEMPTS,
} from "./RunResiliencePolicy.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const MAX_TRACKED_THREADS = 1024;

export interface RunResilienceStartSignal {
  readonly type: "run.started";
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly createdBy: OrchestrationV2Actor;
}

export interface RunResilienceTerminalSignal {
  readonly type: "run.terminal";
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly status: OrchestrationV2Run["status"];
  readonly modelSelection: ModelSelection;
  readonly failure: OrchestrationV2ProviderFailure | null;
  readonly watchdogTimedOut: boolean;
  readonly userInterrupted: boolean;
  readonly hasPartialOutputOrToolCalls: boolean;
}

export type RunResilienceSignal = RunResilienceStartSignal | RunResilienceTerminalSignal;

export type RunResilienceAction = "reset" | "model_failover" | "auto_resumed" | "ignored";

export interface RunResilienceSignalsShape {
  readonly reportRunStarted: (input: Omit<RunResilienceStartSignal, "type">) => Effect.Effect<void>;
  readonly reportRunTerminal: (
    input: Omit<RunResilienceTerminalSignal, "type">,
  ) => Effect.Effect<void>;
  readonly take: Effect.Effect<RunResilienceSignal>;
}

export class RunResilienceSignals extends Context.Service<
  RunResilienceSignals,
  RunResilienceSignalsShape
>()("t3/orchestration-v2/RunResilienceService/RunResilienceSignals") {}

export const layerSignals = Layer.effect(
  RunResilienceSignals,
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<RunResilienceSignal>();
    return RunResilienceSignals.of({
      reportRunStarted: Effect.fn("RunResilienceSignals.reportRunStarted")((input) =>
        Queue.offer(queue, { type: "run.started", ...input }).pipe(Effect.asVoid),
      ),
      reportRunTerminal: Effect.fn("RunResilienceSignals.reportRunTerminal")((input) =>
        Queue.offer(queue, { type: "run.terminal", ...input }).pipe(Effect.asVoid),
      ),
      take: Queue.take(queue),
    });
  }),
);

interface ThreadResilienceState {
  autoResumeAttempts: number;
  readonly triedModelKeys: Set<string>;
}

function failoverReasonLabel(
  reason: Extract<
    ReturnType<typeof classifyModelChainFailoverFailure>,
    { readonly eligible: true }
  >["reason"],
): string {
  switch (reason) {
    case "rate_limit":
      return "rate limiting (429)";
    case "overloaded":
      return "provider overload (529)";
    case "quota_exhausted":
      return "quota exhaustion";
    case "upstream_5xx":
      return "upstream server error (5xx)";
  }
}

export const makeRunResilienceHandler = Effect.fn("RunResilienceWorker.makeHandler")(function* (
  options: { readonly maxAutoResumeAttempts?: number } = {},
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const botThreads = Option.getOrUndefined(yield* Effect.serviceOption(BotThreads.BotThreads));
  const maxAttempts = options.maxAutoResumeAttempts ?? MAX_AUTO_RESUME_ATTEMPTS;
  const states = new Map<ThreadId, ThreadResilienceState>();

  const getOrCreateState = (threadId: ThreadId): ThreadResilienceState => {
    const existing = states.get(threadId);
    if (existing !== undefined) return existing;
    if (states.size >= MAX_TRACKED_THREADS) {
      const oldestKey = states.keys().next().value;
      if (oldestKey !== undefined) states.delete(oldestKey);
    }
    const created: ThreadResilienceState = {
      autoResumeAttempts: 0,
      triedModelKeys: new Set(),
    };
    states.set(threadId, created);
    return created;
  };

  return Effect.fn("RunResilienceWorker.handle")(function* (
    signal: RunResilienceSignal,
  ): Effect.fn.Return<
    RunResilienceAction,
    | Orchestrator.OrchestratorV2Error
    | ThreadManagementService.ThreadManagementProviderInstanceDisabledError
  > {
    if (signal.type === "run.started") {
      if (signal.createdBy === "user") {
        states.delete(signal.threadId);
        return "reset";
      }
      return "ignored";
    }

    if (signal.status === "completed" || signal.userInterrupted) {
      states.delete(signal.threadId);
      return "reset";
    }
    if (signal.status !== "failed") {
      return "ignored";
    }

    const projection = yield* threads
      .getThreadRecords(signal.threadId, ["runs", "runtimeRequests"])
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (projection === null) return "ignored";
    if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
      states.delete(signal.threadId);
      return "ignored";
    }
    if (
      projection.runs.some(
        (run) => ThreadManagementService.isActiveRun(run) || run.status === "queued",
      ) ||
      projection.runtimeRequests.some((request) => request.status === "pending")
    ) {
      return "ignored";
    }
    const latestRun = projection.runs.at(-1);
    if (latestRun !== undefined && latestRun.id !== signal.runId) {
      return "ignored";
    }

    const state = getOrCreateState(signal.threadId);
    const botId = botIdFromThreadTags(projection.thread.tags);
    const failover = classifyModelChainFailoverFailure({
      status: signal.status,
      failure: signal.failure,
      userInterrupted: signal.userInterrupted,
    });
    if (botId !== undefined && botThreads?.pickNextModel !== undefined && failover.eligible) {
      const bot = yield* botThreads.get(botId);
      if (bot !== null && bot.modelChain.length > 0) {
        state.triedModelKeys.add(BotThreads.modelSelectionKey(signal.modelSelection));
        const nextPick = yield* botThreads.pickNextModel({
          chain: bot.modelChain,
          projectId: projection.thread.projectId,
          current: signal.modelSelection,
          triedKeys: state.triedModelKeys,
        });
        if (nextPick !== null) {
          state.triedModelKeys.add(BotThreads.modelSelectionKey(nextPick.selection));
          const noticeMessage = BotThreads.runtimeModelFailoverNotice({
            from: signal.modelSelection,
            to: nextPick.selection,
            reason: failoverReasonLabel(failover.reason),
            skipped: nextPick.skipped,
          });
          yield* Effect.logWarning("orchestration-v2.bot-model-chain.failover", {
            threadId: signal.threadId,
            botId,
            runId: signal.runId,
            reason: failover.reason,
            from: signal.modelSelection,
            to: nextPick.selection,
            skippedCount: nextPick.skipped.length,
          });
          yield* botThreads.postNotice({
            threadId: signal.threadId,
            key: `model-failover:${signal.runId}`,
            title: "Model fallback",
            message: noticeMessage,
          });
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`model-failover:${signal.runId}`),
            messageId: MessageId.make(`model-failover:${signal.runId}`),
            threadId: signal.threadId,
            modelSelection: nextPick.selection,
            text: buildAutoResumePrompt({
              hasPartialOutputOrToolCalls: signal.hasPartialOutputOrToolCalls,
            }),
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          return "model_failover";
        }
      }
    }

    const eligibility = classifyAutoResumeFailure({
      status: signal.status,
      failure: signal.failure,
      watchdogTimedOut: signal.watchdogTimedOut,
      userInterrupted: signal.userInterrupted,
      priorAttempts: state.autoResumeAttempts,
      maxAttempts,
    });
    if (!eligibility.eligible) {
      return "ignored";
    }

    state.autoResumeAttempts += 1;
    yield* Effect.logWarning("orchestration-v2.auto-resume.dispatched", {
      threadId: signal.threadId,
      runId: signal.runId,
      attempt: state.autoResumeAttempts,
      maxAttempts,
      reason: eligibility.reason,
      hasPartialOutputOrToolCalls: signal.hasPartialOutputOrToolCalls,
    });
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`auto-resume:${signal.runId}:${state.autoResumeAttempts}`),
      messageId: MessageId.make(`auto-resume:${signal.runId}:${state.autoResumeAttempts}`),
      threadId: signal.threadId,
      text: buildAutoResumePrompt({
        hasPartialOutputOrToolCalls: signal.hasPartialOutputOrToolCalls,
      }),
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    });
    return "auto_resumed";
  });
});

export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const signals = yield* RunResilienceSignals;
    const handle = yield* makeRunResilienceHandler();
    const lock = yield* KeyedLock.makeRunner<ThreadId>();
    yield* signals.take.pipe(
      Effect.flatMap((signal) =>
        lock.run(
          signal.threadId,
          handle(signal).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.run-resilience.handle-failed", {
                threadId: signal.threadId,
                runId: signal.runId,
                cause,
              }),
            ),
          ),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
);
