// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- plain Node state store for the push gateway.
import * as NodeFS from "node:fs";

import type {
  DirectPushApsEnvironment,
  PushGatewayLiveActivityDeviceRequest,
  PushGatewayLiveActivityPhase,
  PushGatewayLiveActivityStateRequest,
  PushGatewayLiveActivityThreadState,
} from "@t3tools/contracts";

import {
  makeApnsLiveActivityRequest,
  type ApnsLiveActivityEvent,
  type ApnsRequest,
  type LiveActivityAggregateRow,
  type LiveActivityAggregateState,
} from "./apns.ts";
import type { GatewayHost } from "./config.ts";

export const DEFAULT_RUNNING_STATE_TTL_MS = 10 * 60 * 1_000;
export const DEFAULT_WAITING_STATE_TTL_MS = 30 * 60 * 1_000;
export const DEFAULT_TERMINAL_STATE_TTL_MS = 5 * 60 * 1_000;
// Only allow a fresh push-to-start without an updateToken after 30m of full-group idle (past 10m stale-date).
const START_REARM_AFTER_IDLE_MS = 30 * 60 * 1_000;
const MAX_ACTIVITY_ROWS = 5;
const MAX_SUMMARY_TEXT_LENGTH = 120;
const MAX_STATUS_TEXT_LENGTH = 40;
const MAX_DEEP_LINK_LENGTH = 512;

export interface LiveActivityDeviceRecord {
  readonly deviceId: string;
  readonly group: string;
  readonly bundleId: string;
  readonly apsEnvironment: DirectPushApsEnvironment;
  readonly pushToStartToken: string | null;
  readonly activityId: string | null;
  readonly updateToken: string | null;
}

export interface LiveActivityDeviceStore {
  readonly get: (deviceId: string) => LiveActivityDeviceRecord | undefined;
  readonly listByGroup: (group: string) => ReadonlyArray<LiveActivityDeviceRecord>;
  readonly upsert: (record: LiveActivityDeviceRecord) => void;
  readonly delete: (deviceId: string) => void;
}

export function memoryLiveActivityDeviceStore(): LiveActivityDeviceStore {
  const entries = new Map<string, LiveActivityDeviceRecord>();
  return {
    get: (deviceId) => entries.get(deviceId),
    listByGroup: (group) => [...entries.values()].filter((entry) => entry.group === group),
    upsert: (record) => {
      entries.set(record.deviceId, record);
    },
    delete: (deviceId) => {
      entries.delete(deviceId);
    },
  };
}

export function fileLiveActivityDeviceStore(path: string): LiveActivityDeviceStore {
  const entries = new Map<string, LiveActivityDeviceRecord>();
  try {
    const stored: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    if (Array.isArray(stored)) {
      for (const item of stored) {
        if (
          typeof item === "object" &&
          item !== null &&
          typeof item.deviceId === "string" &&
          typeof item.group === "string" &&
          typeof item.bundleId === "string" &&
          (item.apsEnvironment === "sandbox" || item.apsEnvironment === "production")
        ) {
          entries.set(item.deviceId, {
            deviceId: item.deviceId,
            group: item.group,
            bundleId: item.bundleId,
            apsEnvironment: item.apsEnvironment,
            pushToStartToken:
              typeof item.pushToStartToken === "string" ? item.pushToStartToken : null,
            activityId: typeof item.activityId === "string" ? item.activityId : null,
            updateToken: typeof item.updateToken === "string" ? item.updateToken : null,
          });
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const save = () => {
    const temporary = `${path}.${process.pid}.tmp`;
    NodeFS.writeFileSync(temporary, JSON.stringify([...entries.values()]), { mode: 0o600 });
    NodeFS.renameSync(temporary, path);
  };
  return {
    get: (deviceId) => entries.get(deviceId),
    listByGroup: (group) => [...entries.values()].filter((entry) => entry.group === group),
    upsert: (record) => {
      entries.set(record.deviceId, record);
      save();
    },
    delete: (deviceId) => {
      if (entries.delete(deviceId)) save();
    },
  };
}

export interface LiveActivityTtlConfig {
  readonly runningStateTtlMs?: number;
  readonly waitingStateTtlMs?: number;
  readonly terminalStateTtlMs?: number;
}

interface StoredThreadState {
  readonly state: PushGatewayLiveActivityThreadState;
  readonly receivedAtMs: number;
}

export function statusForPhase(phase: PushGatewayLiveActivityPhase): string {
  switch (phase) {
    case "waiting_for_approval":
      return "Approval";
    case "waiting_for_input":
      return "Input";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "starting":
      return "Connecting";
    case "running":
      return "Working";
    case "stale":
      return "Waiting";
  }
}

function phasePriority(phase: PushGatewayLiveActivityPhase): number {
  if (phase === "waiting_for_approval" || phase === "waiting_for_input") return 0;
  if (phase === "failed") return 1;
  if (phase === "starting" || phase === "running") return 2;
  return 3;
}

function isTerminalPhase(phase: PushGatewayLiveActivityPhase): boolean {
  return phase === "completed" || phase === "failed";
}

function truncateText(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed
    .slice(0, maxLength - 3)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd()}...`;
}

function sanitizeDeepLink(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  return truncateText(trimmed, MAX_DEEP_LINK_LENGTH);
}

function toAggregateRow(state: PushGatewayLiveActivityThreadState): LiveActivityAggregateRow {
  return {
    environmentId: state.environmentId,
    threadId: state.threadId,
    ...(state.botId === undefined ? {} : { botId: state.botId }),
    projectTitle: truncateText(state.projectTitle, MAX_SUMMARY_TEXT_LENGTH),
    threadTitle: truncateText(state.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
    modelTitle: truncateText(state.modelTitle, MAX_SUMMARY_TEXT_LENGTH),
    phase: state.phase,
    status: truncateText(statusForPhase(state.phase), MAX_STATUS_TEXT_LENGTH),
    updatedAt: state.updatedAt,
    deepLink: sanitizeDeepLink(state.deepLink),
  };
}

function isEntryExpired(
  entry: StoredThreadState,
  nowMs: number,
  ttl: Required<LiveActivityTtlConfig>,
): boolean {
  const ageMs = nowMs - entry.receivedAtMs;
  if (isTerminalPhase(entry.state.phase)) {
    return ageMs > ttl.terminalStateTtlMs;
  }
  if (entry.state.phase === "waiting_for_approval" || entry.state.phase === "waiting_for_input") {
    return ageMs > ttl.waitingStateTtlMs;
  }
  return ageMs > ttl.runningStateTtlMs;
}

export function aggregateThreadStates(
  entries: ReadonlyArray<StoredThreadState>,
  nowMs: number,
  ttl: Required<LiveActivityTtlConfig>,
): LiveActivityAggregateState | null {
  const live = entries.filter((entry) => !isEntryExpired(entry, nowMs, ttl));
  const active = live.filter((entry) => !isTerminalPhase(entry.state.phase));
  const terminal = live
    .filter((entry) => isTerminalPhase(entry.state.phase))
    .toSorted((a, b) => b.state.updatedAt.localeCompare(a.state.updatedAt));

  if (active.length === 0) {
    const newest = terminal[0];
    if (!newest) return null;
    return {
      title: "Snow Code",
      subtitle: newest.state.phase === "failed" ? "Agent work failed" : "Agent work completed",
      activeCount: 0,
      updatedAt: newest.state.updatedAt,
      activities: terminal.slice(0, MAX_ACTIVITY_ROWS).map((entry) => toAggregateRow(entry.state)),
    };
  }

  const orderedActive = active.toSorted((a, b) => {
    const diff = phasePriority(a.state.phase) - phasePriority(b.state.phase);
    return diff !== 0 ? diff : b.state.updatedAt.localeCompare(a.state.updatedAt);
  });
  const displayed = [...orderedActive, ...terminal].slice(0, MAX_ACTIVITY_ROWS);
  const updatedAt = [...orderedActive, ...terminal].reduce(
    (latest, entry) =>
      entry.state.updatedAt.localeCompare(latest) > 0 ? entry.state.updatedAt : latest,
    displayed[0]?.state.updatedAt ?? new Date(nowMs).toISOString(),
  );

  return {
    title: "Snow Code",
    subtitle: "Agent work in progress",
    activeCount: active.length,
    updatedAt,
    activities: displayed.map((entry) => toAggregateRow(entry.state)),
  };
}

export interface LiveActivityApnsDeliveryResult {
  readonly outcome: "delivered" | "unregister" | "failed";
  readonly apsEnvironment: DirectPushApsEnvironment;
  readonly reason: string | null;
}

export interface LiveActivityHubOptions {
  readonly devices: LiveActivityDeviceStore;
  readonly deliverApns: (
    apsEnvironment: DirectPushApsEnvironment,
    buildRequest: (providerToken: string) => ApnsRequest,
  ) => Promise<LiveActivityApnsDeliveryResult>;
  readonly nowSeconds: () => number;
  readonly log: (event: { readonly ev: string } & Record<string, unknown>) => void;
  readonly ttl?: LiveActivityTtlConfig;
}

export function createLiveActivityHub(options: LiveActivityHubOptions) {
  const ttl: Required<LiveActivityTtlConfig> = {
    runningStateTtlMs: options.ttl?.runningStateTtlMs ?? DEFAULT_RUNNING_STATE_TTL_MS,
    waitingStateTtlMs: options.ttl?.waitingStateTtlMs ?? DEFAULT_WAITING_STATE_TTL_MS,
    terminalStateTtlMs: options.ttl?.terminalStateTtlMs ?? DEFAULT_TERMINAL_STATE_TTL_MS,
  };

  // group -> hostName -> threadKey -> StoredThreadState
  const groupHosts = new Map<string, Map<string, Map<string, StoredThreadState>>>();
  const startDispatchedAt = new Map<string, number>();
  const idleSinceByDevice = new Map<string, number>();
  const lastDeliveredSignature = new Map<string, string>();
  const deviceLocks = new Map<string, Promise<void>>();

  const withDeviceLock = async <T>(deviceId: string, fn: () => Promise<T>): Promise<T> => {
    const previous = deviceLocks.get(deviceId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    deviceLocks.set(deviceId, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (deviceLocks.get(deviceId) === chained) {
        deviceLocks.delete(deviceId);
      }
    }
  };

  const pruneGroup = (group: string, currentMs: number): boolean => {
    const hosts = groupHosts.get(group);
    if (!hosts) return false;
    let removedAny = false;
    for (const [hostName, threads] of hosts) {
      for (const [key, entry] of threads) {
        if (isEntryExpired(entry, currentMs, ttl)) {
          removedAny = true;
          threads.delete(key);
        }
      }
      if (threads.size === 0) hosts.delete(hostName);
    }
    if (hosts.size === 0) groupHosts.delete(group);
    return removedAny;
  };

  const groupAggregate = (group: string, currentMs: number): LiveActivityAggregateState | null => {
    const hosts = groupHosts.get(group);
    if (!hosts) return null;
    const all: Array<StoredThreadState> = [];
    for (const threads of hosts.values()) {
      for (const entry of threads.values()) all.push(entry);
    }
    return aggregateThreadStates(all, currentMs, ttl);
  };

  const sendToDevice = async (
    device: LiveActivityDeviceRecord,
    event: ApnsLiveActivityEvent,
    token: string,
    tokenKind: "pushToStart" | "update",
    state: LiveActivityAggregateState | null,
    currentSeconds: number,
  ): Promise<boolean> => {
    const result = await options.deliverApns(device.apsEnvironment, (providerToken) =>
      makeApnsLiveActivityRequest({
        token,
        bundleId: device.bundleId,
        providerToken,
        event,
        nowEpochSeconds: currentSeconds,
        state,
      }),
    );
    options.log({
      ev: "live-activity-apns",
      group: device.group,
      deviceId: device.deviceId,
      event,
      tokenKind,
      outcome: result.outcome,
      apsEnvironment: result.apsEnvironment,
      reason: result.reason,
    });
    if (result.outcome === "delivered") {
      if (result.apsEnvironment !== device.apsEnvironment) {
        options.devices.upsert({ ...device, apsEnvironment: result.apsEnvironment });
      }
      return true;
    }
    if (result.outcome === "unregister") {
      const latest = options.devices.get(device.deviceId);
      if (latest) {
        if (tokenKind === "update" && latest.updateToken === token) {
          options.devices.upsert({ ...latest, activityId: null, updateToken: null });
          startDispatchedAt.delete(device.deviceId);
          idleSinceByDevice.delete(device.deviceId);
        } else if (tokenKind === "pushToStart" && latest.pushToStartToken === token) {
          options.devices.upsert({ ...latest, pushToStartToken: null });
          startDispatchedAt.delete(device.deviceId);
          idleSinceByDevice.delete(device.deviceId);
        }
      }
    }
    return false;
  };

  const syncDeviceUnlocked = async (
    deviceId: string,
    group: string,
    currentSeconds: number,
  ): Promise<boolean> => {
    const device = options.devices.get(deviceId);
    if (!device || device.group !== group) return false;
    const currentMs = currentSeconds * 1_000;
    const aggregate = groupAggregate(group, currentMs);

    if (aggregate !== null) {
      const signature = JSON.stringify(aggregate);
      if (device.updateToken) {
        if (aggregate.activeCount > 0) {
          idleSinceByDevice.delete(device.deviceId);
        }
        const updateSignature = `update:${device.updateToken}:${signature}`;
        if (lastDeliveredSignature.get(device.deviceId) === updateSignature) {
          return false;
        }
        const ok = await sendToDevice(
          device,
          "update",
          device.updateToken,
          "update",
          aggregate,
          currentSeconds,
        );
        if (ok) {
          lastDeliveredSignature.set(device.deviceId, updateSignature);
        }
        return ok;
      }
      if (aggregate.activeCount > 0 && device.pushToStartToken) {
        if (startDispatchedAt.has(device.deviceId)) {
          const idleSince = idleSinceByDevice.get(device.deviceId);
          if (idleSince === undefined || currentMs - idleSince < START_REARM_AFTER_IDLE_MS) {
            idleSinceByDevice.delete(device.deviceId);
            return false;
          }
          startDispatchedAt.delete(device.deviceId);
          idleSinceByDevice.delete(device.deviceId);
        }
        startDispatchedAt.set(device.deviceId, currentMs);
        idleSinceByDevice.delete(device.deviceId);
        const ok = await sendToDevice(
          device,
          "start",
          device.pushToStartToken,
          "pushToStart",
          aggregate,
          currentSeconds,
        );
        if (ok) {
          lastDeliveredSignature.set(
            device.deviceId,
            `start:${device.pushToStartToken}:${signature}`,
          );
        } else if (startDispatchedAt.get(device.deviceId) === currentMs) {
          startDispatchedAt.delete(device.deviceId);
        }
        return ok;
      }
      if (aggregate.activeCount === 0) {
        if (startDispatchedAt.has(device.deviceId) && !idleSinceByDevice.has(device.deviceId)) {
          idleSinceByDevice.set(device.deviceId, currentMs);
        }
        lastDeliveredSignature.delete(device.deviceId);
      }
      return false;
    }

    // All hosts in the group are idle and the terminal display window has elapsed.
    if (!device.updateToken) {
      if (startDispatchedAt.has(device.deviceId) && !idleSinceByDevice.has(device.deviceId)) {
        idleSinceByDevice.set(device.deviceId, currentMs);
      }
      lastDeliveredSignature.delete(device.deviceId);
      return false;
    }
    startDispatchedAt.delete(device.deviceId);
    idleSinceByDevice.delete(device.deviceId);
    const ok = await sendToDevice(
      device,
      "end",
      device.updateToken,
      "update",
      null,
      currentSeconds,
    );
    const latest = options.devices.get(device.deviceId);
    if (latest && latest.updateToken === device.updateToken) {
      options.devices.upsert({ ...latest, activityId: null, updateToken: null });
    }
    lastDeliveredSignature.delete(device.deviceId);
    return ok;
  };

  const syncDevice = (deviceId: string, group: string, currentSeconds: number): Promise<boolean> =>
    withDeviceLock(deviceId, () => syncDeviceUnlocked(deviceId, group, currentSeconds));

  const syncGroup = async (
    group: string,
    currentSeconds: number,
  ): Promise<{ readonly activeCount: number; readonly delivered: number }> => {
    const aggregate = groupAggregate(group, currentSeconds * 1_000);
    const devices = options.devices.listByGroup(group);
    let delivered = 0;
    for (const device of devices) {
      try {
        if (await syncDevice(device.deviceId, group, currentSeconds)) delivered += 1;
      } catch (error) {
        options.log({
          ev: "live-activity-apns-error",
          group,
          deviceId: device.deviceId,
          error: String(error),
        });
      }
    }
    return { activeCount: aggregate?.activeCount ?? 0, delivered };
  };

  const registerDevice = (
    host: GatewayHost,
    request: PushGatewayLiveActivityDeviceRequest,
  ): Promise<
    { readonly ok: true } | { readonly ok: false; readonly error: "device-in-another-group" }
  > =>
    withDeviceLock(request.deviceId, async () => {
      const existing = options.devices.get(request.deviceId);
      if (existing !== undefined && existing.group !== host.group) {
        return { ok: false, error: "device-in-another-group" } as const;
      }
      const currentSeconds = options.nowSeconds();
      if (!request.enabled) {
        if (existing?.updateToken) {
          await sendToDevice(
            existing,
            "end",
            existing.updateToken,
            "update",
            null,
            currentSeconds,
          ).catch(() => false);
        }
        options.devices.delete(request.deviceId);
        startDispatchedAt.delete(request.deviceId);
        idleSinceByDevice.delete(request.deviceId);
        lastDeliveredSignature.delete(request.deviceId);
        return { ok: true } as const;
      }

      const nextPushToStart =
        request.pushToStartToken === undefined
          ? (existing?.pushToStartToken ?? null)
          : request.pushToStartToken === null
            ? null
            : request.pushToStartToken.toLowerCase();
      const nextActivityId =
        request.activityId === undefined ? (existing?.activityId ?? null) : request.activityId;
      const nextUpdateToken =
        request.updateToken === undefined
          ? (existing?.updateToken ?? null)
          : request.updateToken === null
            ? request.activityId !== null &&
              request.activityId !== undefined &&
              existing?.activityId === request.activityId
              ? (existing.updateToken ?? null)
              : null
            : request.updateToken.toLowerCase();

      const record: LiveActivityDeviceRecord = {
        deviceId: request.deviceId,
        group: host.group,
        bundleId: request.bundleId,
        apsEnvironment: request.apsEnvironment,
        pushToStartToken: nextPushToStart,
        activityId: nextActivityId,
        updateToken: nextUpdateToken,
      };
      options.devices.upsert(record);

      pruneGroup(host.group, currentSeconds * 1_000);
      const aggregate = groupAggregate(host.group, currentSeconds * 1_000);

      const updateTokenChanged =
        nextUpdateToken !== null && nextUpdateToken !== (existing?.updateToken ?? null);
      const hadTrackedActivity =
        (existing?.activityId ?? null) !== null || (existing?.updateToken ?? null) !== null;
      const bothExplicitlyCleared = request.activityId === null && request.updateToken === null;
      const groupIsIdle = aggregate === null || aggregate.activeCount === 0;
      if (updateTokenChanged || (bothExplicitlyCleared && (hadTrackedActivity || groupIsIdle))) {
        startDispatchedAt.delete(request.deviceId);
        idleSinceByDevice.delete(request.deviceId);
        lastDeliveredSignature.delete(request.deviceId);
      }

      if (
        aggregate !== null &&
        (aggregate.activeCount > 0 || (updateTokenChanged && nextUpdateToken !== null))
      ) {
        await syncDeviceUnlocked(record.deviceId, host.group, currentSeconds).catch((error) => {
          options.log({
            ev: "live-activity-replay-error",
            group: host.group,
            deviceId: record.deviceId,
            error: String(error),
          });
        });
      }
      return { ok: true } as const;
    });

  const reportThreadState = async (
    host: GatewayHost,
    request: PushGatewayLiveActivityStateRequest,
  ): Promise<{ readonly activeCount: number; readonly delivered: number }> => {
    const currentSeconds = options.nowSeconds();
    const currentMs = currentSeconds * 1_000;
    const threadKey = `${request.environmentId}:${request.threadId}`;

    let hosts = groupHosts.get(host.group);
    if (!hosts) {
      hosts = new Map();
      groupHosts.set(host.group, hosts);
    }
    let threads = hosts.get(host.name);
    if (!threads) {
      threads = new Map();
      hosts.set(host.name, threads);
    }
    if (request.state === null) {
      threads.delete(threadKey);
      if (threads.size === 0) hosts.delete(host.name);
    } else {
      threads.set(threadKey, { state: request.state, receivedAtMs: currentMs });
    }

    pruneGroup(host.group, currentMs);
    return syncGroup(host.group, currentSeconds);
  };

  const sweepExpired = async (): Promise<void> => {
    const currentSeconds = options.nowSeconds();
    const currentMs = currentSeconds * 1_000;
    for (const group of groupHosts.keys()) {
      if (pruneGroup(group, currentMs)) {
        await syncGroup(group, currentSeconds);
      }
    }
  };

  return {
    registerDevice,
    reportThreadState,
    sweepExpired,
  };
}
