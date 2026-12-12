// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- polls node:os on a Node timer and reads the wall clock, which keeps running while the Mac sleeps.
import * as NodeOS from "node:os";

/** One poll reads the interfaces and checks the timer for sleep. */
export const POLL_MS = 2_000;
/**
 * A tick this late means the machine slept: the timer clock stops in sleep, the wall clock does
 * not. Telegram ticks every 60 s and calls a 120 s gap sleep. This ticks every 2 s, so a wake
 * shows within one tick, and the gap stays well above event-loop stalls.
 */
const SLEEP_GAP_MS = 10_000;
/** A change waits this long, so the steps of one switch (address gone, new address) arrive as one. */
export const SETTLE_MS = 1_000;
/** At most one report per this interval, so a flapping interface cannot start a redial storm. */
export const MIN_REPORT_SPACING_MS = 5_000;

export type NetworkChangeReason = "interfaces" | "wake";

export interface NetworkChange {
  readonly reasons: ReadonlyArray<NetworkChangeReason>;
}

export interface NetworkWatch {
  /** Counts reports so far. A caller compares two readings to learn whether a change came between them. */
  readonly generation: () => number;
  /** Returns the unsubscribe. */
  readonly subscribe: (listener: (change: NetworkChange) => void) => () => void;
  readonly stop: () => void;
}

type Interfaces = ReturnType<typeof NodeOS.networkInterfaces>;

const LINK_LOCAL = /^(fe80:|169\.254\.)/i;

/**
 * The addresses that can carry the relay link, as one comparable string. Loopback and link-local
 * addresses are left out: macOS brings AirDrop and similar interfaces up and down often, and none
 * of them routes to the relay.
 */
export const interfaceFingerprint = (interfaces: Interfaces): string =>
  Object.entries(interfaces)
    .flatMap(([name, addresses]) =>
      (addresses ?? [])
        .filter((address) => !address.internal && !LINK_LOCAL.test(address.address))
        .map((address) => `${name} ${address.address}`),
    )
    .sort()
    .join(",");

/**
 * Reports network switches and wakes from sleep. Node has no event for either, so this polls the
 * interface list and watches its own timer for a gap. Reports are settled and spaced (see the
 * constants), and every report carries every reason seen since the last one.
 */
export const watchNetwork = (
  readInterfaces: () => Interfaces = NodeOS.networkInterfaces,
): NetworkWatch => {
  const listeners = new Set<(change: NetworkChange) => void>();
  let fingerprint = interfaceFingerprint(readInterfaces());
  let lastTick = Date.now();
  let lastReport = Number.NEGATIVE_INFINITY;
  let generation = 0;
  let reasons = new Set<NetworkChangeReason>();
  let reportTimer: ReturnType<typeof setTimeout> | undefined;

  const report = () => {
    reportTimer = undefined;
    lastReport = Date.now();
    generation += 1;
    const change: NetworkChange = { reasons: [...reasons] };
    reasons = new Set();
    for (const listener of listeners) listener(change);
  };

  const schedule = (reason: NetworkChangeReason) => {
    reasons.add(reason);
    if (reportTimer !== undefined) return;
    const delay = Math.max(SETTLE_MS, lastReport + MIN_REPORT_SPACING_MS - Date.now());
    reportTimer = setTimeout(report, delay);
    reportTimer.unref();
  };

  const poll = setInterval(() => {
    const now = Date.now();
    if (now - lastTick >= SLEEP_GAP_MS) schedule("wake");
    lastTick = now;
    const next = interfaceFingerprint(readInterfaces());
    if (next === fingerprint) return;
    fingerprint = next;
    schedule("interfaces");
  }, POLL_MS);
  poll.unref();

  return {
    generation: () => generation,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop: () => {
      clearInterval(poll);
      clearTimeout(reportTimer);
      listeners.clear();
    },
  };
};
