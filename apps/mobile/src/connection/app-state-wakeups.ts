import type { Wakeups } from "@t3tools/client-runtime/connection";

const MOBILE_LONG_BACKGROUND_AFTER_MS = 10_000;

export type MobileApplicationActiveWakeup = Extract<
  Wakeups.ConnectionWakeup,
  "application-active-probe" | "application-active-long"
>;

export function mobileApplicationActiveWakeup(
  backgroundedAtMs: number | null,
  activeAtMs: number,
  inactiveAtMs: number | null = null,
): MobileApplicationActiveWakeup | null {
  if (backgroundedAtMs !== null) {
    return activeAtMs - backgroundedAtMs >= MOBILE_LONG_BACKGROUND_AFTER_MS
      ? "application-active-long"
      : "application-active-probe";
  }
  // iOS can suspend directly from inactive (for example on lock screen); brief inactive
  // overlays (Control Center, alerts) stay silent while long suspensions still wake.
  if (inactiveAtMs !== null && activeAtMs - inactiveAtMs >= MOBILE_LONG_BACKGROUND_AFTER_MS) {
    return "application-active-long";
  }
  return null;
}
