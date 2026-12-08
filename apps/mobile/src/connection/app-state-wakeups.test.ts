import { describe, expect, it } from "@effect/vitest";

import { mobileApplicationActiveWakeup } from "./app-state-wakeups";

describe("mobileApplicationActiveWakeup", () => {
  it.each([
    ["no prior background or inactive", null, 5_000, null, null],
    ["brief inactive without background", null, 9_999, 0, null],
    ["long inactive without background", null, 10_000, 0, "application-active-long"],
    ["background just under 10 s", 0, 9_999, null, "application-active-probe"],
    ["background of 10 s or more", 0, 10_000, null, "application-active-long"],
    [
      "background takes precedence over earlier inactive",
      5_000,
      12_000,
      0,
      "application-active-probe",
    ],
  ] as const)("%s", (_case, backgroundedAtMs, activeAtMs, inactiveAtMs, expected) => {
    expect(mobileApplicationActiveWakeup(backgroundedAtMs, activeAtMs, inactiveAtMs)).toBe(
      expected,
    );
  });
});
