import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

const DEFAULT_ZERO_PROGRESS_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_ZERO_PROGRESS_TICK_MS = 60 * 1000;
const DEFAULT_ZERO_PROGRESS_SLEEP_OVERRUN_MS = 30 * 1000;
const DEFAULT_ZERO_PROGRESS_INTERRUPT_GRACE_MS = 15 * 1000;
export const ZERO_PROGRESS_TIMEOUT_CODE = "zero_progress_timeout";

export interface ZeroProgressWatchdogSettings {
  /** Active model-wait budget before timing out; <= 0 disables the watchdog. */
  readonly timeoutMs: number;
  /** Length of each sliced timer tick. */
  readonly tickMs: number;
  /** Wall-clock overrun past `tickMs` classified as OS lid-close / sleep (0 budget charged). */
  readonly sleepOverrunThresholdMs: number;
  /** Wait after graceful `interruptTurn` before force-closing the provider session. */
  readonly gracefulInterruptTimeoutMs: number;
}

export class ZeroProgressWatchdogConfig extends Context.Reference<ZeroProgressWatchdogSettings>(
  "t3/orchestration-v2/ZeroProgressWatchdogConfig",
  {
    defaultValue: () => ({
      timeoutMs: DEFAULT_ZERO_PROGRESS_TIMEOUT_MS,
      tickMs: DEFAULT_ZERO_PROGRESS_TICK_MS,
      sleepOverrunThresholdMs: DEFAULT_ZERO_PROGRESS_SLEEP_OVERRUN_MS,
      gracefulInterruptTimeoutMs: DEFAULT_ZERO_PROGRESS_INTERRUPT_GRACE_MS,
    }),
  },
) {}

const WATCHDOG_PAUSE_TOOL_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);

const WATCHDOG_PAUSE_REQUEST_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "approval_request",
  "user_input_request",
  "secret_request",
  "link_request",
  "handoff_request",
  "feedback_request",
]);

export interface ZeroProgressWatchdogState {
  readonly stalledMs: number;
  readonly activeTools: ReadonlySet<string>;
  readonly pendingRequests: ReadonlySet<string>;
  readonly activeChildren: ReadonlySet<string>;
  readonly lastWallClockMs: number;
  readonly timedOut: boolean;
}

export interface ZeroProgressTickResult {
  readonly state: ZeroProgressWatchdogState;
  readonly outcome: "counting" | "paused" | "sleep_skipped" | "timed_out";
  readonly wallElapsedMs: number;
}

export function createZeroProgressWatchdogState(nowWallClockMs: number): ZeroProgressWatchdogState {
  return {
    stalledMs: 0,
    activeTools: new Set(),
    pendingRequests: new Set(),
    activeChildren: new Set(),
    lastWallClockMs: nowWallClockMs,
    timedOut: false,
  };
}

export function isZeroProgressWatchdogPaused(state: ZeroProgressWatchdogState): boolean {
  return (
    state.activeTools.size > 0 || state.pendingRequests.size > 0 || state.activeChildren.size > 0
  );
}

export function recordZeroProgressEvent(
  state: ZeroProgressWatchdogState,
  event: ProviderAdapter.ProviderAdapterV2Event,
  nowWallClockMs: number,
  rootProviderTurnId: ProviderTurnId | null,
): ZeroProgressWatchdogState {
  let activeTools = state.activeTools;
  let pendingRequests = state.pendingRequests;
  let activeChildren = state.activeChildren;

  if (event.type === "runtime_request.updated") {
    const next = new Set(pendingRequests);
    if (event.runtimeRequest.status === "pending") {
      next.add(event.runtimeRequest.id);
    } else {
      next.delete(event.runtimeRequest.id);
    }
    pendingRequests = next;
  } else if (event.type === "turn_item.updated") {
    const item = event.turnItem;
    const active = isOrchestrationV2WorkActive(item.status);
    if (WATCHDOG_PAUSE_TOOL_ITEM_TYPES.has(item.type)) {
      const next = new Set(activeTools);
      if (active) next.add(item.id);
      else next.delete(item.id);
      activeTools = next;
    } else if (WATCHDOG_PAUSE_REQUEST_ITEM_TYPES.has(item.type)) {
      const next = new Set(pendingRequests);
      if (active) next.add(`item:${item.id}`);
      else next.delete(`item:${item.id}`);
      pendingRequests = next;
    }
  } else if (event.type === "subagent.updated") {
    const next = new Set(activeChildren);
    if (isOrchestrationV2WorkActive(event.subagent.status)) {
      next.add(`subagent:${event.subagent.id}`);
    } else {
      next.delete(`subagent:${event.subagent.id}`);
    }
    activeChildren = next;
  } else if (
    event.type === "provider_turn.updated" &&
    rootProviderTurnId !== null &&
    event.providerTurn.id !== rootProviderTurnId
  ) {
    const next = new Set(activeChildren);
    if (
      event.providerTurn.status === "completed" ||
      event.providerTurn.status === "interrupted" ||
      event.providerTurn.status === "failed" ||
      event.providerTurn.status === "cancelled"
    ) {
      next.delete(`turn:${event.providerTurn.id}`);
    } else {
      next.add(`turn:${event.providerTurn.id}`);
    }
    activeChildren = next;
  }

  return {
    ...state,
    stalledMs: 0,
    activeTools,
    pendingRequests,
    activeChildren,
    lastWallClockMs: nowWallClockMs,
  };
}

export function advanceZeroProgressTick(
  state: ZeroProgressWatchdogState,
  nowWallClockMs: number,
  settings: Pick<ZeroProgressWatchdogSettings, "timeoutMs" | "tickMs" | "sleepOverrunThresholdMs">,
): ZeroProgressTickResult {
  const wallElapsedMs = nowWallClockMs - state.lastWallClockMs;
  if (state.timedOut) {
    return {
      state: { ...state, lastWallClockMs: nowWallClockMs },
      outcome: "timed_out",
      wallElapsedMs,
    };
  }
  // A lid-close / OS sleep stretches one tick far past its nominal interval, or NTP jumps backwards.
  if (wallElapsedMs < 0 || wallElapsedMs - settings.tickMs > settings.sleepOverrunThresholdMs) {
    return {
      state: { ...state, lastWallClockMs: nowWallClockMs },
      outcome: "sleep_skipped",
      wallElapsedMs,
    };
  }
  if (isZeroProgressWatchdogPaused(state)) {
    return {
      state: { ...state, lastWallClockMs: nowWallClockMs },
      outcome: "paused",
      wallElapsedMs,
    };
  }
  const chargedMs = Math.min(wallElapsedMs, settings.tickMs);
  const nextStalledMs = state.stalledMs + chargedMs;
  const timedOut = settings.timeoutMs > 0 && nextStalledMs >= settings.timeoutMs;
  return {
    state: {
      ...state,
      stalledMs: nextStalledMs,
      lastWallClockMs: nowWallClockMs,
      timedOut,
    },
    outcome: timedOut ? "timed_out" : "counting",
    wallElapsedMs,
  };
}

export interface ZeroProgressWatchdogHandle {
  readonly observe: (
    event: ProviderAdapter.ProviderAdapterV2Event,
    rootProviderTurnId: ProviderTurnId | null,
  ) => Effect.Effect<void>;
  readonly markRootSettled: Effect.Effect<void>;
  readonly didTimeout: Effect.Effect<boolean>;
  readonly stop: Effect.Effect<void>;
}

export const startZeroProgressWatchdog = Effect.fn("ZeroProgressWatchdog.start")(function* (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerThreadId: ProviderThreadId;
  readonly settings: ZeroProgressWatchdogSettings;
  readonly isRootSettled: Effect.Effect<boolean>;
  readonly interruptGracefully: Effect.Effect<boolean>;
  readonly forceCloseSession: Effect.Effect<void>;
  readonly readWallClockMs?: Effect.Effect<number>;
}): Effect.fn.Return<ZeroProgressWatchdogHandle> {
  const readWallClockMs = input.readWallClockMs ?? Clock.currentTimeMillis;
  if (input.settings.timeoutMs <= 0 || input.settings.tickMs <= 0) {
    return {
      observe: () => Effect.void,
      markRootSettled: Effect.void,
      didTimeout: Effect.succeed(false),
      stop: Effect.void,
    };
  }

  let state = createZeroProgressWatchdogState(yield* readWallClockMs);
  let settled = false;

  const triggerTimeout = Effect.fn("ZeroProgressWatchdog.triggerTimeout")(function* () {
    yield* Effect.logWarning("orchestration-v2.watchdog.zero-progress-timeout", {
      threadId: input.threadId,
      runId: input.runId,
      providerThreadId: input.providerThreadId,
      stalledMs: state.stalledMs,
      timeoutMs: input.settings.timeoutMs,
    });
    const interrupted = yield* input.interruptGracefully.pipe(
      Effect.timeoutOption(Duration.millis(input.settings.gracefulInterruptTimeoutMs)),
      Effect.map((result) => result._tag === "Some" && result.value),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("orchestration-v2.watchdog.graceful-interrupt-failed", {
            threadId: input.threadId,
            runId: input.runId,
            cause,
          }).pipe(Effect.as(false)),
      ),
    );
    if (interrupted && !settled && !(yield* input.isRootSettled)) {
      const graceDeadlineMs =
        (yield* Clock.currentTimeMillis) + input.settings.gracefulInterruptTimeoutMs;
      while (
        !settled &&
        !(yield* input.isRootSettled) &&
        (yield* Clock.currentTimeMillis) < graceDeadlineMs
      ) {
        yield* Effect.sleep(
          Duration.millis(Math.min(250, input.settings.gracefulInterruptTimeoutMs)),
        );
      }
    }
    if (settled || (yield* input.isRootSettled)) return;
    yield* Effect.logWarning("orchestration-v2.watchdog.force-closing-session", {
      threadId: input.threadId,
      runId: input.runId,
      providerThreadId: input.providerThreadId,
      gracefulInterruptAccepted: interrupted,
    });
    yield* input.forceCloseSession.pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("orchestration-v2.watchdog.force-close-failed", {
            threadId: input.threadId,
            runId: input.runId,
            cause,
          }),
      ),
    );
  });

  const fiber = yield* Effect.gen(function* () {
    while (!settled && !(yield* input.isRootSettled)) {
      yield* Effect.sleep(Duration.millis(input.settings.tickMs));
      if (settled || (yield* input.isRootSettled)) return;
      const nowMs = yield* readWallClockMs;
      const result = advanceZeroProgressTick(state, nowMs, input.settings);
      state = result.state;
      if (result.outcome === "sleep_skipped") {
        yield* Effect.logInfo("orchestration-v2.watchdog.sleep-detected", {
          threadId: input.threadId,
          runId: input.runId,
          wallElapsedMs: result.wallElapsedMs,
          tickMs: input.settings.tickMs,
        });
        continue;
      }
      if (result.outcome === "timed_out") {
        yield* triggerTimeout();
        return;
      }
    }
  }).pipe(Effect.forkDetach);

  return {
    observe: Effect.fn("ZeroProgressWatchdog.observe")(function* (
      event: ProviderAdapter.ProviderAdapterV2Event,
      rootProviderTurnId: ProviderTurnId | null,
    ) {
      if (settled || state.timedOut) return;
      const nowMs = yield* readWallClockMs;
      state = recordZeroProgressEvent(state, event, nowMs, rootProviderTurnId);
    }),
    markRootSettled: Effect.suspend(() => {
      settled = true;
      return Fiber.interrupt(fiber).pipe(Effect.asVoid);
    }),
    didTimeout: Effect.sync(() => state.timedOut),
    stop: Effect.suspend(() => {
      settled = true;
      return Fiber.interrupt(fiber).pipe(Effect.asVoid);
    }),
  };
});
