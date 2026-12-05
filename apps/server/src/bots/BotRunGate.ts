import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotMemoryReview from "./BotMemoryReview.ts";
import * as BotRecall from "./BotRecall.ts";
import * as BotTidy from "./BotTidy.ts";

/** The run gate for bots' own memory tasks; each part answers only for its own task. */
export const layer = Layer.effect(
  ScheduledTaskService.ScheduledTaskRunGate,
  Effect.gen(function* () {
    const tidy = yield* BotTidy.makeRunGate;
    const review = yield* BotMemoryReview.makeRunGate;
    return {
      skipReason: Effect.fn("BotRunGate.skipReason")(function* (task) {
        return (yield* tidy.skipReason(task)) ?? (yield* review.skipReason(task));
      }),
      prompt: review.prompt,
      runSucceeded: (task) => Effect.andThen(tidy.runSucceeded(task), review.runSucceeded(task)),
    } satisfies ScheduledTaskService.ScheduledTaskRunGate["Service"];
  }),
).pipe(Layer.provide(BotRecall.layer));
