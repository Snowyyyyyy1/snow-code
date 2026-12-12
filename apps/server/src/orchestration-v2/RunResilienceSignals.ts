import type {
  ModelSelection,
  OrchestrationV2Actor,
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

// Kept apart from RunResilienceService so run execution can report runs without importing
// ThreadManagementService, which would close an import cycle through Orchestrator.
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
