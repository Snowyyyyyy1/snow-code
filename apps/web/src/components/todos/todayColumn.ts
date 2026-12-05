import { THREAD_MAIN_CONTENT_MIN_WIDTH } from "../threadSidebarWidth";

/** The pinned Today column's persisted pin state. Shared by the layout and the Today page. */
export const TODAY_COLUMN_PINNED_STORAGE_KEY = "t3code:today-column-pinned";
export const TODAY_COLUMN_WIDTH_STORAGE_KEY = "t3code:today-column-width";
export const TODAY_COLUMN_DEFAULT_WIDTH = 360;
export const TODAY_COLUMN_MIN_WIDTH = 280;
export const TODAY_COLUMN_MAX_WIDTH = 560;

/**
 * The widest the column may be in this viewport. The main content keeps its minimum
 * width, and the column never drops below its own minimum.
 */
export function resolveTodayColumnMaximumWidth(viewportWidth: number): number {
  return Math.max(
    TODAY_COLUMN_MIN_WIDTH,
    Math.min(TODAY_COLUMN_MAX_WIDTH, Math.floor(viewportWidth) - THREAD_MAIN_CONTENT_MIN_WIDTH),
  );
}

export function clampTodayColumnWidth(width: number, viewportWidth: number): number {
  return Math.min(
    resolveTodayColumnMaximumWidth(viewportWidth),
    Math.max(TODAY_COLUMN_MIN_WIDTH, Math.round(width)),
  );
}

/** Companion mode is a Today page URL flag: `?companion=1`, parsed as a number, string, or boolean. */
export function isTodayCompanionSearch(search: unknown): boolean {
  if (typeof search !== "object" || search === null) return false;
  const companion: unknown = (search as { readonly companion?: unknown }).companion;
  return companion === true || companion === 1 || companion === "1" || companion === "true";
}
