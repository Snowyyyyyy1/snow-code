/**
 * [INPUT]: depends on the schedule helpers from ./scheduledTaskForm.ts
 * [OUTPUT]: provides regression coverage for schedule draft conversion and labels
 * [POS]: the unit test companion of settings/scheduledTaskForm.ts
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { describe, expect, it } from "@effect/vitest";
import { mFallback } from "gt-i18n";

import {
  DEFAULT_SCHEDULE,
  describeSchedule,
  scheduleDraftForTask,
  scheduleFromDraft,
  toggleWeekday,
} from "./scheduledTaskForm.ts";

describe("scheduleDraftForTask", () => {
  it("opens legacy sub-minute schedules at the writable minimum", () => {
    const draft = scheduleDraftForTask({ schedule: { type: "interval", everyMs: 30_000 } });
    expect(draft.intervalMinutes).toBe("1");
    expect(scheduleFromDraft(draft)).toEqual({ type: "interval", everyMs: 60_000 });
  });

  it("keeps a cron schedule, such as a bot's memory review, when saved", () => {
    const schedule = { type: "cron", expression: "23 * * * *", timeZone: "Europe/Berlin" } as const;
    expect(scheduleFromDraft(scheduleDraftForTask({ schedule }))).toEqual(schedule);
  });

  it("round-trips dedupe settings and rejects invalid windows", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 3600,
    };
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, dedupe } });
    expect(scheduleFromDraft(draft)).toMatchObject({ dedupe });
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: " \n ",
        coalesceKey: " \t ",
        coalesceWindowSeconds: "",
      }),
    ).toMatchObject({ dedupe: {} });
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: `  ${dedupe.replayKey}  `,
        coalesceKey: `\t${dedupe.coalesceKey}\n`,
      }),
    ).toMatchObject({ dedupe });
    expect(
      scheduleFromDraft({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" }),
    ).toMatchObject({ dedupe: {} });
    for (const coalesceWindowSeconds of ["9", "3601", "1.5", "abc"]) {
      expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds })).toBeNull();
    }
  });

  it("keeps a webhook signature on save without sending a secret", () => {
    const signature = {
      header: "x-hub-signature-256",
      encoding: "hex" as const,
      prefix: "sha256=",
    };
    const saved = scheduleFromDraft(
      scheduleDraftForTask({ schedule: { type: "webhook", signature } }),
    );
    expect(saved).toEqual({ type: "webhook", signature, maxDeliveryAgeMinutes: null, dedupe: {} });
    expect(saved?.type === "webhook" && saved.signature && "secret" in saved.signature).toBe(false);
  });

  it("round-trips webhook filters and refuses an invalid one", () => {
    const filters = [
      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      { path: "body.label.name", op: "in", value: ["needs review", "agent:fix"] },
    ] as const;
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, filters } });
    // Untouched rows are left out, so the server keeps whatever is stored now.
    expect(scheduleFromDraft(draft)).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
    expect(scheduleFromDraft({ ...draft, filters: draft.filters.slice(1) })).toMatchObject({
      filters: filters.slice(1),
    });
    expect(
      scheduleFromDraft({ ...draft, filters: [{ id: "f1", path: "", op: "exists", value: "" }] }),
    ).toBeNull();
  });
});

describe("cron schedules", () => {
  it("opens a stored cron schedule as editable fields and saves edits", () => {
    const draft = scheduleDraftForTask({
      schedule: { type: "cron", expression: "30 8 * * 1", timeZone: "Europe/Berlin" },
    });
    expect(draft).toMatchObject({
      mode: "cron",
      cronExpression: "30 8 * * 1",
      cronTimeZone: "Europe/Berlin",
    });
    expect(scheduleFromDraft({ ...draft, cronExpression: "0 9 * * *", cronTimeZone: "" })).toEqual({
      type: "cron",
      expression: "0 9 * * *",
    });
  });

  it("refuses an invalid expression or zone instead of saving", () => {
    const draft = { ...DEFAULT_SCHEDULE, mode: "cron" as const };
    expect(scheduleFromDraft(draft)).toEqual({ type: "cron", expression: "0 9 * * 1-5" });
    expect(scheduleFromDraft({ ...draft, cronExpression: "0 9 * *" })).toBeNull();
    expect(scheduleFromDraft({ ...draft, cronTimeZone: "Mars/Olympus" })).toBeNull();
  });
});

describe("scheduleFromDraft", () => {
  it("rejects an empty day selection rather than silently scheduling every day", () => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [] })).toBeNull();
  });

  it.each([
    ["1.5", 90_000],
    ["2,5", 150_000],
    [" 2,5 ", 150_000],
    [String(60_001 / 60_000), 60_001],
  ])("preserves a valid %s minute interval when saving", (intervalMinutes, everyMs) => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes })).toEqual({
      type: "interval",
      everyMs,
    });
  });

  it.each(["0,5", "2,5,0", "Infinity", "150119987580", ""])(
    "rejects invalid interval minutes: %s",
    (intervalMinutes) => {
      expect(
        scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes }),
      ).toBeNull();
    },
  );
});

it("rejects dedupe keys without valid request placeholders", () => {
  expect(
    scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "webhook", replayKey: "literal" }),
  ).toBeNull();
  expect(
    scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "webhook", coalesceKey: "{{body.bad" }),
  ).toBeNull();
});

describe("describeSchedule", () => {
  it("names interval and webhook schedules", () => {
    const describe = (schedule: Parameters<typeof describeSchedule>[0]["schedule"]) =>
      describeSchedule({ schedule, nextRunAt: null }, undefined, mFallback, "en");
    expect(describe({ type: "interval", everyMs: 7_200_000 })).toBe("Every 2 hours");
    expect(describe({ type: "interval", everyMs: 5_400_000 })).toBe("Every 1 hour 30 minutes");
    expect(describe({ type: "interval", everyMs: 60_000 })).toBe("Every minute");
    expect(describe({ type: "webhook", signature: null })).toBe("On webhook");
  });
});

describe("toggleWeekday", () => {
  it("adds in order and removes", () => {
    expect(toggleWeekday([1, 5], 3)).toEqual([1, 3, 5]);
    expect(toggleWeekday([1, 3, 5], 3)).toEqual([1, 5]);
  });
});
