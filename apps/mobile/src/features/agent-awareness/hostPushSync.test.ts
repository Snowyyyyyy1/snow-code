import { EnvironmentId, type DirectPushRegisterLiveActivityInput } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  hostLiveActivityPlan,
  hostPushPlan,
  makeHostLiveActivitySync,
  makeHostPushSync,
  selectAndDeduplicateLiveActivities,
  type HostLiveActivityContext,
  type HostPushContext,
} from "./hostPushSync";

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

const liveActivityPayload = (
  overrides: Partial<DirectPushRegisterLiveActivityInput> = {},
): DirectPushRegisterLiveActivityInput => ({
  deviceId: "device-1",
  bundleId: "moe.snw.snowcode",
  apsEnvironment: "production",
  enabled: true,
  pushToStartToken: "11".repeat(40),
  ...overrides,
});

function liveActivityContext(
  overrides: Partial<HostLiveActivityContext> = {},
): HostLiveActivityContext {
  return {
    platform: "ios",
    supportsPush: true,
    cloudLinked: false,
    enabled: true,
    payload: liveActivityPayload(),
    environmentIds: [MBP, MINI],
    ...overrides,
  };
}

describe("hostLiveActivityPlan", () => {
  it("registers on iOS without a T3 account and without notification alert permission", () => {
    expect(hostLiveActivityPlan(liveActivityContext())).toBe("register");
    expect(hostLiveActivityPlan(liveActivityContext({ platform: "android" }))).toBe("idle");
    expect(hostLiveActivityPlan(liveActivityContext({ supportsPush: false }))).toBe("idle");
    expect(hostLiveActivityPlan(liveActivityContext({ cloudLinked: true }))).toBe("disable");
    expect(hostLiveActivityPlan(liveActivityContext({ enabled: false }))).toBe("disable");
  });
});

describe("makeHostLiveActivitySync", () => {
  it("registers pushToStartToken and re-syncs when updateToken arrives or switch turns off", async () => {
    let current = liveActivityContext();
    const calls: Array<{ env: EnvironmentId; input: DirectPushRegisterLiveActivityInput }> = [];
    const sync = makeHostLiveActivitySync({
      readContext: () => Promise.resolve(current),
      register: (env, input) => {
        calls.push({ env, input });
        return Promise.resolve({ delivery: env === MINI ? "missing-credentials" : "ready" });
      },
      onStatusChange: () => {},
    });

    await sync.sync();
    await sync.sync();
    expect(calls).toHaveLength(2);
    expect([...sync.statuses()]).toEqual([
      [MBP, "registered"],
      [MINI, "missing-credentials"],
    ]);

    // Update token arrives -> re-registers on both hosts.
    current = liveActivityContext({
      payload: liveActivityPayload({ activityId: "act-1", updateToken: "22".repeat(40) }),
    });
    await sync.sync();
    expect(calls).toHaveLength(4);
    expect(calls[2]?.input.updateToken).toBe("22".repeat(40));

    // Switch turned off -> disables on both hosts and clears statuses.
    current = liveActivityContext({ enabled: false });
    await sync.sync();
    expect(calls).toHaveLength(6);
    expect(calls[4]?.input.enabled).toBe(false);
    expect(sync.statuses().size).toBe(0);
  });
});

describe("selectAndDeduplicateLiveActivities", () => {
  it("keeps the newest Live Activity and immediately ends all older duplicates", () => {
    const ended: Array<string> = [];
    const makeActivity = (id: string) => ({
      id,
      end: (policy?: "immediate") => {
        ended.push(`${id}:${policy ?? "default"}`);
        return Promise.resolve();
      },
    });
    const kept = selectAndDeduplicateLiveActivities([
      makeActivity("act-1"),
      makeActivity("act-2"),
      makeActivity("act-3"),
    ]);
    expect(kept?.id).toBe("act-3");
    expect(ended).toEqual(["act-1:immediate", "act-2:immediate"]);
    expect(selectAndDeduplicateLiveActivities([])).toBeNull();
  });
});
