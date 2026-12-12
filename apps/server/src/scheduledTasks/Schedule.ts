import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  type ScheduledTaskCronSchedule,
  type ScheduledTaskSchedule,
} from "@t3tools/contracts";
import * as Cron from "effect/Cron";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

function cronZone(
  schedule: ScheduledTaskCronSchedule,
  from: DateTime.DateTime,
): DateTime.TimeZone | string {
  return schedule.timeZone ?? (DateTime.isZoned(from) ? from.zone : "UTC");
}

/** The first instant on the far side of the offset change that ends at `at`. */
function offsetChangeBefore(at: number, zone: DateTime.TimeZone | string): number {
  const offset = (ms: number) =>
    DateTime.zonedOffset(DateTime.makeZonedUnsafe(ms, { timeZone: zone }));
  const after = offset(at);
  let changed = at - DAY_MS;
  if (offset(changed) === after) return at;
  let unchanged = at;
  while (unchanged - changed > MINUTE_MS) {
    const middle = changed + Math.floor((unchanged - changed) / 2 / MINUTE_MS) * MINUTE_MS;
    if (offset(middle) === after) unchanged = middle;
    else changed = middle;
  }
  return unchanged;
}

function nextCronRunAt(
  schedule: ScheduledTaskCronSchedule,
  from: DateTime.DateTime,
): DateTime.DateTime | null {
  const zone = cronZone(schedule, from);
  const parsed = Cron.parse(schedule.expression, zone, { onDstOverlap: "later" });
  if (Result.isFailure(parsed)) return null;
  const cron = parsed.success;
  const fromMs = DateTime.toEpochMillis(from);
  let next = Cron.next(cron, fromMs).getTime();
  // Cron resolves a skipped local time to the same distance past the gap; run when the
  // clocks change instead, unless that moment has already passed.
  if (!Cron.match(cron, next)) {
    const changedAt = offsetChangeBefore(next, zone);
    next = changedAt > fromMs ? changedAt : Cron.next(cron, next).getTime();
  }
  return DateTime.makeUnsafe(next);
}

export function parseTimeOfDay(value: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function effectiveIntervalMs(everyMs: number): number {
  return Math.max(everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS);
}

export function nextScheduledRunAt(
  schedule: ScheduledTaskSchedule,
  from: DateTime.DateTime,
): DateTime.DateTime | null {
  if (schedule.type === "webhook") return null;
  if (schedule.type === "once") {
    const runAt = DateTime.make(schedule.runAt);
    return Option.isSome(runAt) &&
      DateTime.toEpochMillis(runAt.value) > DateTime.toEpochMillis(from)
      ? runAt.value
      : null;
  }
  if (schedule.type === "cron") return nextCronRunAt(schedule, from);
  if (schedule.type === "interval") {
    // Intervals advance elapsed time, including across daylight-saving changes.
    return DateTime.addDuration(from, effectiveIntervalMs(schedule.everyMs));
  }

  const time = parseTimeOfDay(schedule.timeOfDay);
  if (time === null) return null;
  const weekdays =
    schedule.weekdays && schedule.weekdays.length > 0 ? new Set(schedule.weekdays) : null;
  for (let offset = -1; offset <= 7; offset += 1) {
    const targetDay = DateTime.add(from, { days: offset });
    if (weekdays !== null && !weekdays.has(DateTime.toParts(targetDay).weekDay)) continue;
    // Resolve the wall time afresh: keeping the offset of `from` would pick the
    // repeated fall-back hour once `from` is in it, scheduling the slot twice.
    const candidate = DateTime.mutate(targetDay, (date) =>
      date.setUTCHours(time.hour, time.minute, 0, 0),
    );
    if (DateTime.toEpochMillis(candidate) <= DateTime.toEpochMillis(from)) continue;
    return candidate;
  }
  return null;
}

function weekdayKey(weekdays: ReadonlyArray<number> | undefined): string {
  const unique = [...new Set(weekdays ?? [])].toSorted((x, y) => x - y);
  if (unique.length === 0 || unique.length === 7) return "daily";
  return unique.join(",");
}

export function isSameSchedule(a: ScheduledTaskSchedule, b: ScheduledTaskSchedule): boolean {
  if (a.type === "interval") {
    return (
      b.type === "interval" && effectiveIntervalMs(a.everyMs) === effectiveIntervalMs(b.everyMs)
    );
  }
  if (a.type === "webhook") return b.type === "webhook";
  if (a.type === "once") return b.type === "once" && Date.parse(a.runAt) === Date.parse(b.runAt);
  if (a.type === "cron") {
    const fields = (expression: string) => expression.trim().split(/\s+/).join(" ");
    return (
      b.type === "cron" &&
      fields(a.expression) === fields(b.expression) &&
      a.timeZone === b.timeZone
    );
  }
  if (b.type !== "fixed_time") return false;
  // Compare parsed times so padded-hour edits do not reschedule pending runs.
  const aTime = parseTimeOfDay(a.timeOfDay);
  const bTime = parseTimeOfDay(b.timeOfDay);
  return (
    aTime !== null &&
    bTime !== null &&
    aTime.hour === bTime.hour &&
    aTime.minute === bTime.minute &&
    weekdayKey(a.weekdays) === weekdayKey(b.weekdays)
  );
}

const MISSED_FIXED_TIME_GRACE_MS = 10 * MINUTE_MS;

/** Wall-clock schedules skip a run missed while the server was down; intervals run it late. */
export function isMissedWallClockRun(
  schedule: ScheduledTaskSchedule,
  dueAt: DateTime.DateTime,
  now: DateTime.DateTime,
): boolean {
  if (schedule.type !== "fixed_time" && schedule.type !== "cron") return false;
  return DateTime.toEpochMillis(now) - DateTime.toEpochMillis(dueAt) > MISSED_FIXED_TIME_GRACE_MS;
}

/**
 * The fixed-time or cron slot that `now` is no more than the grace period past, if any. A server
 * back after missing one slot can still be on time for a later one.
 */
export function currentWallClockSlot(
  schedule: ScheduledTaskSchedule,
  now: DateTime.DateTime,
): DateTime.DateTime | null {
  if (schedule.type !== "fixed_time" && schedule.type !== "cron") return null;
  // The search starts after `from`, so start just before the earliest slot still on time.
  const slot = nextScheduledRunAt(
    schedule,
    DateTime.subtract(now, { milliseconds: MISSED_FIXED_TIME_GRACE_MS + 1 }),
  );
  return slot !== null && DateTime.toEpochMillis(slot) <= DateTime.toEpochMillis(now) ? slot : null;
}
