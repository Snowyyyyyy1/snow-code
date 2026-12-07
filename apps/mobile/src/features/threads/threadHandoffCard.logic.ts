import { type BotHomeReach, botHomeOffline } from "@t3tools/client-runtime/bots";

/** What the card says about a thread that moved away. */
export type DepartedCardNotice = "connecting" | "offline" | "continues";

/**
 * A bot that moved away reads as connecting until its home stays away for
 * `BOT_HOME_OFFLINE_AFTER_MS`, or cannot be connected at all; then it reads as offline.
 */
export function departedCardNotice(input: {
  readonly botMove: boolean;
  /** This device is pairing with the machine the thread moved to. */
  readonly pairing: boolean;
  readonly reach: BotHomeReach;
  readonly waitedOut: boolean;
}): DepartedCardNotice {
  if (input.pairing) return "connecting";
  if (!input.botMove || input.reach === "connected") return "continues";
  return botHomeOffline(input.reach, input.waitedOut) ? "offline" : "connecting";
}
