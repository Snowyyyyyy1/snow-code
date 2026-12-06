import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { hostPushPlan, makeHostPushSync, type HostPushContext } from "./hostPushSync";

const MBP = EnvironmentId.make("env-mbp");
const MINI = EnvironmentId.make("env-mini");

const device = {
  deviceId: "device-1",
  label: "iPhone",
  platform: "ios" as const,
  pushToken: "ab".repeat(32),
  bundleId: "moe.snw.snowcode",
  apsEnvironment: "production" as const,
};

function context(overrides: Partial<HostPushContext> = {}): HostPushContext {
  return {
    platform: "ios",
    cloudLinked: false,
    enabled: true,
    permissionGranted: true,
    deviceId: "device-1",
    device,
    environmentIds: [MBP, MINI],
    ...overrides,
  };
}

function harness(options: { readonly failOn?: EnvironmentId } = {}) {
  let current = context();
  const calls: Array<string> = [];
  const sync = makeHostPushSync({
    readContext: () => Promise.resolve(current),
    register: (environmentId) => {
      calls.push(`register ${environmentId}`);
      return environmentId === options.failOn
        ? Promise.reject(new Error("unknown method"))
        : Promise.resolve({ delivery: environmentId === MINI ? "missing-credentials" : "ready" });
    },
    unregister: (environmentId) => {
      calls.push(`unregister ${environmentId}`);
      return Promise.resolve();
    },
    onStatusChange: () => {},
  });
  return {
    sync,
    calls,
    set: (next: Partial<HostPushContext>) => {
      current = context(next);
    },
  };
}

describe("hostPushPlan", () => {
  it("registers only on iOS, without a T3 account, with permission and the switch on", () => {
    expect(hostPushPlan(context())).toBe("register");
    expect(hostPushPlan(context({ platform: "android" }))).toBe("idle");
    expect(hostPushPlan(context({ cloudLinked: true }))).toBe("unregister");
    expect(hostPushPlan(context({ enabled: false }))).toBe("unregister");
    expect(hostPushPlan(context({ permissionGranted: false }))).toBe("idle");
  });
});

describe("makeHostPushSync", () => {
  it("registers with every connected host once and reports what each host can do", async () => {
    const { sync, calls } = harness();
    await sync.sync();
    await sync.sync();
    expect(calls).toEqual([`register ${MBP}`, `register ${MINI}`]);
    expect([...sync.statuses()]).toEqual([
      [MBP, "registered"],
      [MINI, "missing-credentials"],
    ]);
  });

  it("moves to the relay after sign-in by dropping the phone from each host", async () => {
    const { sync, calls, set } = harness();
    await sync.sync();
    set({ cloudLinked: true });
    await sync.sync();
    await sync.sync();
    expect(calls.slice(2)).toEqual([`unregister ${MBP}`, `unregister ${MINI}`]);
    expect(sync.statuses().size).toBe(0);
  });

  it("registers again after a host reconnects or the token rotates", async () => {
    const { sync, calls, set } = harness();
    await sync.sync();
    set({ environmentIds: [MBP] });
    await sync.sync();
    set({});
    await sync.sync();
    set({ device: { ...device, pushToken: "cd".repeat(32) } });
    await sync.sync();
    expect(calls).toEqual([
      `register ${MBP}`,
      `register ${MINI}`,
      `register ${MINI}`,
      `register ${MBP}`,
      `register ${MINI}`,
    ]);
  });

  it("retries a host that refused the registration on the next pass", async () => {
    const { sync, calls } = harness({ failOn: MINI });
    await sync.sync();
    expect(sync.statuses().get(MINI)).toBe("unavailable");
    await sync.sync();
    expect(calls).toEqual([`register ${MBP}`, `register ${MINI}`, `register ${MINI}`]);
  });
});
