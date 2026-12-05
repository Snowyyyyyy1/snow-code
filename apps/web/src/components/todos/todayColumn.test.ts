import { describe, expect, it } from "vite-plus/test";

import {
  clampTodayColumnWidth,
  isTodayCompanionSearch,
  resolveTodayColumnMaximumWidth,
  TODAY_COLUMN_MAX_WIDTH,
  TODAY_COLUMN_MIN_WIDTH,
} from "./todayColumn";

describe("pinned Today column width", () => {
  it("keeps a stored width inside 280 to 560 px", () => {
    expect(clampTodayColumnWidth(100, 1920)).toBe(TODAY_COLUMN_MIN_WIDTH);
    expect(clampTodayColumnWidth(900, 1920)).toBe(TODAY_COLUMN_MAX_WIDTH);
    expect(clampTodayColumnWidth(360, 1920)).toBe(360);
  });

  it("narrows below the stored width when the viewport cannot fit it", () => {
    expect(resolveTodayColumnMaximumWidth(1000)).toBe(360);
    expect(clampTodayColumnWidth(560, 1000)).toBe(360);
  });

  it("never drops below the minimum even in a narrow viewport", () => {
    expect(resolveTodayColumnMaximumWidth(600)).toBe(TODAY_COLUMN_MIN_WIDTH);
    expect(clampTodayColumnWidth(360, 600)).toBe(TODAY_COLUMN_MIN_WIDTH);
  });
});

describe("Today companion search flag", () => {
  it("reads the flag however the router parsed the query value", () => {
    expect(isTodayCompanionSearch({ companion: "1" })).toBe(true);
    expect(isTodayCompanionSearch({ companion: 1 })).toBe(true);
    expect(isTodayCompanionSearch({ companion: true })).toBe(true);
    expect(isTodayCompanionSearch({ companion: "true" })).toBe(true);
  });

  it("is off for a page without the flag", () => {
    expect(isTodayCompanionSearch({})).toBe(false);
    expect(isTodayCompanionSearch({ companion: "0" })).toBe(false);
    expect(isTodayCompanionSearch(undefined)).toBe(false);
  });
});
