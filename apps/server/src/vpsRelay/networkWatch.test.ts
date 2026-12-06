import type * as NodeOS from "node:os";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  MIN_REPORT_SPACING_MS,
  POLL_MS,
  SETTLE_MS,
  interfaceFingerprint,
  watchNetwork,
  type NetworkChange,
} from "./networkWatch.ts";

type Interfaces = ReturnType<typeof NodeOS.networkInterfaces>;

const START_MS = 1_796_551_200_000;

/** Moves the wall clock without running timers, as a Mac asleep does. */
const sleepFor = (milliseconds: number) =>
  vi.setSystemTime((vi.getMockedSystemTime()?.getTime() ?? START_MS) + milliseconds);

const address = (address: string, internal = false): NodeOS.NetworkInterfaceInfo =>
  address.includes(":")
    ? {
        address,
        netmask: "ffff:ffff:ffff:ffff::",
        family: "IPv6",
        mac: "00:00:00:00:00:00",
        internal,
        cidr: null,
        scopeid: 0,
      }
    : {
        address,
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal,
        cidr: null,
      };

const wifi: Interfaces = { lo0: [address("127.0.0.1", true)], en0: [address("192.168.1.20")] };
const otherWifi: Interfaces = { lo0: [address("127.0.0.1", true)], en0: [address("10.0.0.7")] };

/** A watch over interfaces the test sets, and the changes it reported. */
const start = (initial: Interfaces) => {
  let current = initial;
  const watch = watchNetwork(() => current);
  const changes: Array<NetworkChange> = [];
  watch.subscribe((change) => changes.push(change));
  return {
    watch,
    changes,
    set: (next: Interfaces) => {
      current = next;
    },
  };
};

describe("networkWatch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START_MS);
  });
  afterEach(() => vi.useRealTimers());

  it("fingerprints routable addresses only", () => {
    const withNoise: Interfaces = {
      ...wifi,
      awdl0: [address("fe80::1")],
      bridge0: [address("169.254.3.4")],
    };
    expect(interfaceFingerprint(withNoise)).toBe(interfaceFingerprint(wifi));
    expect(interfaceFingerprint(wifi)).toBe("en0 192.168.1.20");
    expect(interfaceFingerprint(otherWifi)).not.toBe(interfaceFingerprint(wifi));
  });

  it("stays quiet while nothing changes", () => {
    const { watch, changes } = start(wifi);
    vi.advanceTimersByTime(60_000);
    expect(changes).toEqual([]);
    expect(watch.generation()).toBe(0);
    watch.stop();
  });

  it("reports an address change once it settles", () => {
    const { watch, changes, set } = start(wifi);
    set(otherWifi);
    vi.advanceTimersByTime(POLL_MS);
    expect(changes).toEqual([]);
    vi.advanceTimersByTime(SETTLE_MS);
    expect(changes).toEqual([{ reasons: ["interfaces"] }]);
    expect(watch.generation()).toBe(1);
    watch.stop();
  });

  it("reports a flapping interface at most once per spacing interval", () => {
    const { watch, changes, set } = start(wifi);
    const flapFor = 30_000;
    for (let elapsed = 0; elapsed < flapFor; elapsed += POLL_MS) {
      set(elapsed % (2 * POLL_MS) === 0 ? otherWifi : wifi);
      vi.advanceTimersByTime(POLL_MS);
    }
    vi.advanceTimersByTime(MIN_REPORT_SPACING_MS);
    expect(changes.length).toBeGreaterThan(1);
    expect(changes.length).toBeLessThanOrEqual(flapFor / MIN_REPORT_SPACING_MS + 1);
    watch.stop();
  });

  it("reports a wake when its timer fires long after the wall clock moved on", () => {
    const { watch, changes } = start(wifi);
    vi.advanceTimersByTime(POLL_MS);
    sleepFor(10 * 60_000);
    vi.advanceTimersByTime(POLL_MS + SETTLE_MS);
    expect(changes).toEqual([{ reasons: ["wake"] }]);
    watch.stop();
  });

  it("takes a late timer for a busy event loop, not a wake", () => {
    const { watch, changes } = start(wifi);
    sleepFor(5_000);
    vi.advanceTimersByTime(POLL_MS + SETTLE_MS);
    expect(changes).toEqual([]);
    watch.stop();
  });

  it("joins a wake and the new network it woke on into one report", () => {
    const { watch, changes, set } = start(wifi);
    sleepFor(10 * 60_000);
    set(otherWifi);
    vi.advanceTimersByTime(POLL_MS + SETTLE_MS);
    expect(changes).toEqual([{ reasons: ["wake", "interfaces"] }]);
    watch.stop();
  });

  it("stops polling and reporting once stopped", () => {
    const { watch, changes, set } = start(wifi);
    set(otherWifi);
    vi.advanceTimersByTime(POLL_MS);
    watch.stop();
    vi.advanceTimersByTime(60_000);
    expect(changes).toEqual([]);
  });
});
