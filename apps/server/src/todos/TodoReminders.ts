import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as TodoService from "./TodoService.ts";

/**
 * Fires due reminders on the scheduler's tick. Clients see `reminderFiredAt` change on
 * `todos.subscribe` and notify; the stored mark keeps a restart from firing one twice.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const todos = yield* TodoService.TodoService;
    yield* scheduler.register("todo-reminders", todos.fireDueReminders);
  }),
);
