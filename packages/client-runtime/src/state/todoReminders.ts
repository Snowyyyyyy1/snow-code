import type { IsoDate } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { todoKey } from "./todoOutline.ts";
import type { ScopedTodo } from "./todos.ts";

/**
 * Reports reminders the server fires while this client watches. The first list and to-dos
 * first seen later stay quiet, so opening the app does not replay old reminders.
 */
export function createTodoReminderTracker() {
  let firedByKey: Map<string, boolean> | null = null;
  return {
    observe(todos: ReadonlyArray<ScopedTodo>): ReadonlyArray<ScopedTodo> {
      const next = new Map<string, boolean>();
      const fresh: ScopedTodo[] = [];
      for (const scoped of todos) {
        const key = todoKey(scoped.environmentId, scoped.todo.id);
        const fired = scoped.todo.reminderFiredAt !== null;
        next.set(key, fired);
        if (fired && firedByKey?.get(key) === false && scoped.todo.completedAt === null) {
          fresh.push(scoped);
        }
      }
      // An environment still loading must not make its to-dos look new once it arrives.
      if (firedByKey !== null) {
        for (const [key, fired] of firedByKey) if (!next.has(key)) next.set(key, fired);
      }
      firedByKey = next;
      return fresh;
    },
  };
}

/** Reminders still to come, for a client that schedules them on the device. */
export function upcomingReminders(
  todos: ReadonlyArray<ScopedTodo>,
  now: string,
): ReadonlyArray<ScopedTodo & { readonly remindAt: string }> {
  const nowMs = Date.parse(now);
  return todos.flatMap((scoped) => {
    const { remindAt, reminderFiredAt, completedAt } = scoped.todo;
    if (remindAt === null || reminderFiredAt !== null || completedAt !== null) return [];
    return Date.parse(remindAt) > nowMs ? [{ ...scoped, remindAt }] : [];
  });
}

export type DayPreset = "today" | "tomorrow" | "next-week";

/** The local day a "move to" preset names; next week is the coming Monday. */
export function dayFromPreset(preset: DayPreset, now: DateTime.Zoned): IsoDate {
  const weekday = DateTime.getPart(now, "weekDay");
  const days = preset === "today" ? 0 : preset === "tomorrow" ? 1 : (8 - weekday) % 7 || 7;
  return DateTime.formatIsoDate(DateTime.add(now, { days }));
}

/** The day `days` after (or before, when negative) a YYYY-MM-DD day. */
export function shiftDay(day: IsoDate, days: number): IsoDate {
  return DateTime.formatIsoDate(DateTime.add(DateTime.makeUnsafe(`${day}T12:00:00Z`), { days }));
}

export type RemindAtPreset = "in-1-hour" | "this-evening" | "tomorrow-morning";

/** The moment a preset names, in the user's zone: evening is 18:00, morning is 09:00. */
export function remindAtFromPreset(preset: RemindAtPreset, now: DateTime.Zoned): string {
  if (preset === "in-1-hour") return DateTime.formatIso(DateTime.add(now, { hours: 1 }));
  const day = preset === "tomorrow-morning" ? DateTime.add(now, { days: 1 }) : now;
  const at = DateTime.setParts(DateTime.startOf(day, "day"), {
    hour: preset === "tomorrow-morning" ? 9 : 18,
  });
  return DateTime.formatIso(at);
}
