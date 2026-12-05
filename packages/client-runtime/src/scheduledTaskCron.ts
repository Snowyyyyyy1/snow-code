import { ScheduledTaskCronSchedule } from "@t3tools/contracts";
import * as Cron from "effect/Cron";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const DEFAULT_CRON_EXPRESSION = "0 9 * * 1-5";

export interface CronFields {
  /** Five fields, such as `0 9 * * 1-5`. */
  readonly expression: string;
  /** IANA zone; empty runs in the server's zone. */
  readonly timeZone: string;
}

const decodeCronSchedule = Schema.decodeUnknownOption(ScheduledTaskCronSchedule);

/** True for five fields that Effect's cron parser accepts. */
export function cronExpressionValid(expression: string): boolean {
  const trimmed = expression.trim();
  return trimmed.split(/\s+/).length === 5 && Result.isSuccess(Cron.parse(trimmed));
}

/** The schedule to save, checked with the server's schema, or null when it would not save. */
export function cronScheduleFromFields(fields: CronFields): ScheduledTaskCronSchedule | null {
  if (!cronExpressionValid(fields.expression)) return null;
  const timeZone = fields.timeZone.trim();
  return Option.getOrNull(
    decodeCronSchedule({
      type: "cron",
      expression: fields.expression.trim(),
      ...(timeZone ? { timeZone } : {}),
    }),
  );
}

/**
 * The next runs of a cron schedule, for a preview. Null when the expression or zone is invalid.
 * A run that falls in a skipped daylight-saving hour may differ from the server's by that hour.
 */
export function cronPreviewRuns(
  fields: CronFields,
  serverTimeZone: string | undefined,
  fromMs: number,
  count = 3,
): ReadonlyArray<Date> | null {
  const schedule = cronScheduleFromFields(fields);
  if (schedule === null) return null;
  const parsed = Cron.parse(schedule.expression, schedule.timeZone ?? serverTimeZone ?? "UTC", {
    onDstOverlap: "later",
  });
  if (Result.isFailure(parsed)) return null;
  const runs: Date[] = [];
  let from = fromMs;
  while (runs.length < count) {
    const next = Cron.next(parsed.success, from);
    runs.push(next);
    from = next.getTime();
  }
  return runs;
}
