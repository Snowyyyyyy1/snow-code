import { describe, expect, it } from "vite-plus/test";

import {
  cronExpressionValid,
  cronPreviewRuns,
  cronScheduleFromFields,
} from "./scheduledTaskCron.ts";

describe("cronScheduleFromFields", () => {
  it("trims the fields and leaves out a blank zone", () => {
    expect(cronScheduleFromFields({ expression: " 0 9 * * 1-5 ", timeZone: " " })).toEqual({
      type: "cron",
      expression: "0 9 * * 1-5",
    });
    expect(cronScheduleFromFields({ expression: "0 9 * * *", timeZone: "Europe/Berlin" })).toEqual({
      type: "cron",
      expression: "0 9 * * *",
      timeZone: "Europe/Berlin",
    });
  });

  it("rejects anything but five valid fields, and an unknown zone", () => {
    expect(cronExpressionValid("0 9 * *")).toBe(false);
    expect(cronExpressionValid("0 0 9 * * *")).toBe(false);
    expect(cronExpressionValid("99 9 * * *")).toBe(false);
    expect(
      cronScheduleFromFields({ expression: "0 9 * * *", timeZone: "Mars/Olympus" }),
    ).toBeNull();
  });
});

describe("cronPreviewRuns", () => {
  it("lists the next runs in the schedule's zone, falling back to the server's", () => {
    const from = Date.parse("2026-12-03T10:00:00.000Z");
    expect(
      cronPreviewRuns({ expression: "0 9 * * *", timeZone: "" }, "UTC", from, 2)?.map((run) =>
        run.toISOString(),
      ),
    ).toEqual(["2026-12-04T09:00:00.000Z", "2026-12-05T09:00:00.000Z"]);
    expect(
      cronPreviewRuns({ expression: "0 9 * * *", timeZone: "Europe/Berlin" }, "UTC", from, 1)?.map(
        (run) => run.toISOString(),
      ),
    ).toEqual(["2026-12-04T08:00:00.000Z"]);
  });

  it("is null for an invalid draft", () => {
    expect(cronPreviewRuns({ expression: "nope", timeZone: "" }, "UTC", 0)).toBeNull();
  });
});
