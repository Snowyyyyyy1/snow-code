import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { ConnectionRouteKind } from "./routes.ts";

export type ReconnectPlatform = "desktop" | "web" | "ios" | "android";

/** What ended the session: the signal whose health check failed, else how the socket closed. */
export type ReconnectCause =
  | "sleep"
  | "network-change"
  | "app-resume"
  | "user-retry"
  | "unanswered-request"
  | "timeout"
  | "server-closed"
  | "socket-closed";

/** One outage of an environment's session, from losing it to the next session. */
export interface ReconnectRecord {
  readonly environmentId: string;
  readonly platform: ReconnectPlatform | "unknown";
  readonly cause: ReconnectCause;
  /** The last failed attempt's `failureCause`, else its `reason`; null when none failed. */
  readonly lastFailure: string | null;
  readonly disconnectedAt: number;
  readonly recoveredAt: number;
  readonly durationMs: number;
  /** Connection attempts it took, the one that recovered included. */
  readonly attempts: number;
  readonly route: ConnectionRouteKind | "unknown";
}

/**
 * Names the platform in reconnect records, and keeps them on this device where nothing else does.
 * The supervisor writes each record as an `EnvironmentSupervisor.reconnected` span, which web and
 * desktop send to the primary server's local trace file; mobile has no such file and passes
 * `record` instead.
 */
export class ReconnectLog extends Context.Service<
  ReconnectLog,
  {
    readonly platform: ReconnectPlatform;
    readonly record?: (record: ReconnectRecord) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/connection/reconnectLog") {}
