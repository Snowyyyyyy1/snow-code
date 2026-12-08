import type {
  DirectPushLiveActivityGatewayConfig,
  DirectPushRegisterDeviceInput,
  DirectPushRegisterDeviceResult,
  DirectPushRegisterLiveActivityInput,
  EnvironmentId,
} from "@t3tools/contracts";

/**
 * Without a T3 account, the phone registers its APNs token with every paired host, and each host
 * pushes alerts for its own threads. With an account, the managed relay delivers instead, so the
 * hosts drop this phone to avoid a second copy of every alert.
 */
export type HostPushPlan = "register" | "unregister" | "idle";

/** `unavailable`: the host is too old for direct push, or the request failed; retried later. */
export type HostPushStatus = "registered" | "missing-credentials" | "unavailable";

export interface HostPushContext {
  readonly platform: string;
  readonly cloudLinked: boolean;
  readonly enabled: boolean;
  readonly permissionGranted: boolean;
  readonly deviceId: string;
  /** Null until iOS hands out a token, which needs the push entitlement and permission. */
  readonly device: DirectPushRegisterDeviceInput | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}

export function hostPushPlan(
  context: Pick<HostPushContext, "platform" | "cloudLinked" | "enabled" | "permissionGranted">,
): HostPushPlan {
  if (context.platform !== "ios") return "idle";
  if (context.cloudLinked || !context.enabled) return "unregister";
  return context.permissionGranted ? "register" : "idle";
}

function registrationSignature(device: DirectPushRegisterDeviceInput): string {
  return [
    device.deviceId,
    device.pushToken,
    device.bundleId,
    device.apsEnvironment,
    device.label,
  ].join("|");
}

const UNREGISTERED = "unregistered";

export function makeHostPushSync(deps: {
  readonly readContext: () => Promise<HostPushContext>;
  readonly register: (
    environmentId: EnvironmentId,
    input: DirectPushRegisterDeviceInput,
  ) => Promise<DirectPushRegisterDeviceResult>;
  readonly unregister: (environmentId: EnvironmentId, deviceId: string) => Promise<void>;
  readonly onStatusChange: () => void;
}) {
  // What each connected host last accepted, so reconnects and foregrounds repeat nothing.
  const applied = new Map<EnvironmentId, string>();
  let statuses: ReadonlyMap<EnvironmentId, HostPushStatus> = new Map();
  let running: Promise<void> | null = null;
  let rerun = false;

  const setStatus = (environmentId: EnvironmentId, status: HostPushStatus | null) => {
    if ((statuses.get(environmentId) ?? null) === status) return;
    const next = new Map(statuses);
    if (status === null) next.delete(environmentId);
    else next.set(environmentId, status);
    statuses = next;
    deps.onStatusChange();
  };

  const syncEnvironment = async (environmentId: EnvironmentId, context: HostPushContext) => {
    const plan = hostPushPlan(context);
    if (plan === "unregister") {
      if (applied.get(environmentId) === UNREGISTERED) return;
      // An old host has no such method; there is nothing on it to remove either.
      await deps.unregister(environmentId, context.deviceId).catch(() => undefined);
      applied.set(environmentId, UNREGISTERED);
      setStatus(environmentId, null);
      return;
    }
    if (plan === "idle" || context.device === null) return;
    const signature = registrationSignature(context.device);
    if (applied.get(environmentId) === signature) return;
    try {
      const result = await deps.register(environmentId, context.device);
      applied.set(environmentId, signature);
      setStatus(environmentId, result.delivery === "ready" ? "registered" : "missing-credentials");
    } catch {
      setStatus(environmentId, "unavailable");
    }
  };

  const runOnce = async () => {
    const context = await deps.readContext();
    const connected = new Set(context.environmentIds);
    // A host that reconnects registers again: it may have restarted or lost the device.
    for (const environmentId of [...applied.keys(), ...statuses.keys()]) {
      if (connected.has(environmentId)) continue;
      applied.delete(environmentId);
      setStatus(environmentId, null);
    }
    await Promise.all(
      context.environmentIds.map((environmentId) => syncEnvironment(environmentId, context)),
    );
  };

  /** Coalesces bursts: one pass runs at a time, and a request during it runs one more pass. */
  const sync = (): Promise<void> => {
    if (running) {
      rerun = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          rerun = false;
          await runOnce();
        } while (rerun);
      } finally {
        running = null;
      }
    })();
    return running;
  };

  return {
    sync,
    statuses: () => statuses,
  };
}

export type HostLiveActivityPlan = "register" | "disable" | "idle";

export interface DeduplicatableLiveActivity {
  readonly end: (dismissalPolicy?: "immediate") => Promise<void>;
}

/**
 * Keeps only the newest Live Activity instance and immediately ends any older duplicates left
 * behind by earlier push-to-start deliveries while the phone was locked.
 */
export function selectAndDeduplicateLiveActivities<T extends DeduplicatableLiveActivity>(
  activities: ReadonlyArray<T>,
): T | null {
  if (activities.length === 0) return null;
  if (activities.length > 1) {
    for (const extra of activities.slice(0, -1)) {
      void extra.end("immediate").catch(() => undefined);
    }
  }
  return activities[activities.length - 1] ?? null;
}

export interface HostLiveActivityContext {
  readonly platform: string;
  readonly supportsPush: boolean;
  readonly cloudLinked: boolean;
  readonly enabled: boolean;
  readonly payload: DirectPushRegisterLiveActivityInput | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}

export function hostLiveActivityPlan(
  context: Pick<HostLiveActivityContext, "platform" | "supportsPush" | "cloudLinked" | "enabled">,
): HostLiveActivityPlan {
  if (context.platform !== "ios" || !context.supportsPush) return "idle";
  if (context.cloudLinked || !context.enabled) return "disable";
  return "register";
}

function liveActivitySignature(input: DirectPushRegisterLiveActivityInput): string {
  return [
    input.deviceId,
    input.bundleId,
    input.apsEnvironment,
    input.enabled ? "1" : "0",
    input.pushToStartToken ?? "",
    input.activityId ?? "",
    input.updateToken ?? "",
  ].join("|");
}

export function makeHostLiveActivitySync(deps: {
  readonly readContext: () => Promise<HostLiveActivityContext>;
  readonly register: (
    environmentId: EnvironmentId,
    input: DirectPushRegisterLiveActivityInput,
  ) => Promise<DirectPushRegisterDeviceResult>;
  readonly onGatewayConfig?: (
    config: DirectPushLiveActivityGatewayConfig | null,
    payload: DirectPushRegisterLiveActivityInput,
  ) => void;
  readonly onStatusChange: () => void;
}) {
  const applied = new Map<EnvironmentId, string>();
  let statuses: ReadonlyMap<EnvironmentId, HostPushStatus> = new Map();
  let running: Promise<void> | null = null;
  let rerun = false;

  const setStatus = (environmentId: EnvironmentId, status: HostPushStatus | null) => {
    if ((statuses.get(environmentId) ?? null) === status) return;
    const next = new Map(statuses);
    if (status === null) next.delete(environmentId);
    else next.set(environmentId, status);
    statuses = next;
    deps.onStatusChange();
  };

  const syncEnvironment = async (
    environmentId: EnvironmentId,
    context: HostLiveActivityContext,
  ) => {
    const plan = hostLiveActivityPlan(context);
    if (plan === "idle" || context.payload === null) return;
    if (plan === "disable") {
      if (applied.get(environmentId) === UNREGISTERED) return;
      const disablePayload: DirectPushRegisterLiveActivityInput = {
        deviceId: context.payload.deviceId,
        bundleId: context.payload.bundleId,
        apsEnvironment: context.payload.apsEnvironment,
        enabled: false,
      };
      await deps.register(environmentId, disablePayload).catch(() => undefined);
      deps.onGatewayConfig?.(null, disablePayload);
      applied.set(environmentId, UNREGISTERED);
      setStatus(environmentId, null);
      return;
    }
    const signature = liveActivitySignature(context.payload);
    if (applied.get(environmentId) === signature) return;
    try {
      const result = await deps.register(environmentId, context.payload);
      if (result.gatewayConfig) {
        deps.onGatewayConfig?.(result.gatewayConfig, context.payload);
      }
      applied.set(environmentId, signature);
      setStatus(environmentId, result.delivery === "ready" ? "registered" : "missing-credentials");
    } catch {
      setStatus(environmentId, "unavailable");
    }
  };

  const runOnce = async () => {
    const context = await deps.readContext();
    const connected = new Set(context.environmentIds);
    for (const environmentId of [...applied.keys(), ...statuses.keys()]) {
      if (connected.has(environmentId)) continue;
      applied.delete(environmentId);
      setStatus(environmentId, null);
    }
    await Promise.all(
      context.environmentIds.map((environmentId) => syncEnvironment(environmentId, context)),
    );
  };

  const sync = (): Promise<void> => {
    if (running) {
      rerun = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          rerun = false;
          await runOnce();
        } while (rerun);
      } finally {
        running = null;
      }
    })();
    return running;
  };

  return {
    sync,
    statuses: () => statuses,
  };
}
