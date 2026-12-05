import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { currentWallClockSlot, isSameSchedule, nextScheduledRunAt } from "./Schedule.ts";

describe("scheduled task schedule calculation", () => {
  it("skips to the next matching fixed-time weekday", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      DateTime.makeZonedUnsafe(
        {
          year: 2026,
          month: 7,
          day: 3,
          hour: 10,
          minute: 0,
          second: 0,
          millisecond: 0,
        },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const parts = next ? DateTime.toParts(next) : null;
    expect(parts?.weekDay).toBe(1);
    expect(parts?.hour).toBe(9);
    expect(parts?.minute).toBe(0);
  });

  it.each([
    { from: "2026-11-01T05:00:00.000Z", expected: "2026-11-01T05:30:00.000Z" },
    { from: "2026-11-01T05:31:00.000Z", expected: "2026-11-08T06:30:00.000Z" },
    { from: "2026-11-01T06:00:00.000Z", expected: "2026-11-08T06:30:00.000Z" },
  ])("schedules a repeated fall-back time once from $from", ({ from, expected }) => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "01:30", weekdays: [0] },
      DateTime.makeZonedUnsafe(from, { timeZone: "America/New_York" }),
    );
    expect(next ? DateTime.formatIso(next) : null).toBe(expected);
  });

  const cronNext = (
    schedule: { expression: string; timeZone?: string },
    from: string,
    zone = "America/New_York",
  ) => {
    const next = nextScheduledRunAt(
      { type: "cron", ...schedule },
      DateTime.makeZonedUnsafe(from, { timeZone: zone }),
    );
    return next ? DateTime.formatIso(next) : null;
  };

  it.each([
    // 01:30 New York happens at 05:30Z (EDT) and again at 06:30Z (EST) on 2026-11-01.
    { from: "2026-11-01T04:00:00.000Z", expected: "2026-11-01T06:30:00.000Z" },
    { from: "2026-11-01T05:31:00.000Z", expected: "2026-11-01T06:30:00.000Z" },
    { from: "2026-11-01T06:30:00.000Z", expected: "2026-11-02T06:30:00.000Z" },
  ])(
    "runs a repeated cron time once, at the later occurrence, from $from",
    ({ from, expected }) => {
      expect(cronNext({ expression: "30 1 * * *" }, from)).toBe(expected);
    },
  );

  it.each([
    // 02:30 New York does not exist on 2026-03-08: clocks jump from 02:00 EST to 03:00 EDT at 07:00Z.
    { from: "2026-03-08T05:00:00.000Z", expected: "2026-03-08T07:00:00.000Z" },
    { from: "2026-03-08T07:10:00.000Z", expected: "2026-03-09T06:30:00.000Z" },
  ])("runs a skipped cron time when the clocks change, from $from", ({ from, expected }) => {
    expect(cronNext({ expression: "30 2 * * *" }, from)).toBe(expected);
  });

  it("steps a cron in its own zone, not the server's", () => {
    // Berlin skips 02:00-03:00 on 2026-03-29 (01:00Z) and repeats 02:00-03:00 on 2026-10-25.
    const berlin = (expression: string, from: string) =>
      cronNext({ expression, timeZone: "Europe/Berlin" }, from, "America/Los_Angeles");
    expect(berlin("15 2 * * *", "2026-03-28T23:00:00.000Z")).toBe("2026-03-29T01:00:00.000Z");
    expect(berlin("15 2 * * *", "2026-10-24T23:00:00.000Z")).toBe("2026-10-25T01:15:00.000Z");
    expect(berlin("0 9 * * 1-5", "2026-12-04T09:00:00.000Z")).toBe("2026-12-07T08:00:00.000Z");
  });

  it("keeps every quarter hour across the fall-back hour without repeating it", () => {
    const runs: Array<string> = [];
    let from = "2026-11-01T05:40:00.000Z";
    for (let index = 0; index < 4; index += 1) {
      from = cronNext({ expression: "*/15 * * * *" }, from)!;
      runs.push(from);
    }
    expect(runs).toEqual([
      "2026-11-01T06:00:00.000Z",
      "2026-11-01T06:15:00.000Z",
      "2026-11-01T06:30:00.000Z",
      "2026-11-01T06:45:00.000Z",
    ]);
  });

  it("compares schedules structurally", () => {
    expect(
      isSameSchedule(
        { type: "cron", expression: "0  9 * * 1-5" },
        { type: "cron", expression: "0 9 * * 1-5" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "cron", expression: "0 9 * * 1-5" },
        { type: "cron", expression: "0 9 * * 1-5", timeZone: "Europe/Berlin" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
        { type: "once", runAt: "2026-11-01T08:00:00.000Z" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 60_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 30_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 120_000 }),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [5, 1] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 5, 5] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [] },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:30" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000 },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(false);
  });

  it.each([
    { now: "2026-12-05T09:05:00.000Z", expected: "2026-12-05T09:00:00.000Z" },
    { now: "2026-12-05T09:20:00.000Z", expected: null },
  ])("finds the cron slot a server back at $now is still on time for", ({ now, expected }) => {
    const slot = currentWallClockSlot(
      { type: "cron", expression: "0 * * * *" },
      DateTime.makeZonedUnsafe(now, { timeZone: "UTC" }),
    );
    expect(slot ? DateTime.formatIso(slot) : null).toBe(expected);
  });
});
