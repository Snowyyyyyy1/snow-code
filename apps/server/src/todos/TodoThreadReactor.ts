import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as TodoService from "./TodoService.ts";

const changeFor = (type: string): TodoService.TodoThreadChange | null => {
  switch (type) {
    case "thread.settled":
      return "settled";
    case "thread.unsettled":
      return "unsettled";
    case "thread.deleted":
      return "deleted";
    default:
      return null;
  }
};

/** Keeps to-dos linked to a thread in step with it: settled, unsettled, or deleted. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const todos = yield* TodoService.TodoService;
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        const change = changeFor(event.type);
        if (change === null) return Effect.void;
        return todos.followThread(change, event.threadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("updating to-dos for a thread failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("to-do thread event stream failed", { cause }),
        ),
      ),
    );
  }),
);
