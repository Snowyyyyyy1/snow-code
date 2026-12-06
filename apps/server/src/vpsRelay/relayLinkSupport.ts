import type * as NodeTls from "node:tls";

import type { VpsRelayProblem, VpsRelaySettings } from "@t3tools/contracts";
import * as Duration from "effect/Duration";

export const DIAL_TIMEOUT_MS = 10_000;

/** Waits before the next dial: doubling from one second to a 30 second cap. */
export const reconnectDelay = (attempt: number): Duration.Duration =>
  Duration.millis(Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt - 1)));

export interface RelayLinkInput {
  readonly relay: VpsRelaySettings;
  readonly secureContext: NodeTls.SecureContext;
  /** Trust anchor for the relay's own certificate. Unset, the system store decides; tests pass a private one. */
  readonly ca?: string;
  /** `open` counts live mux links, or idle pooled streams on the legacy transport. */
  readonly onPoolChange: (
    open: number,
    problem: VpsRelayProblem | undefined,
    transport: "mux" | "pool",
  ) => void;
  readonly onStreamOpen?: () => void;
  readonly onClient: (socket: NodeTls.TLSSocket) => void;
  /** Runs when the relay says webhooks are held; it never opens streams. */
  readonly onHooksPending: (count: number) => void;
}

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
]);

export const problemOf = (error: unknown): VpsRelayProblem => {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (typeof code !== "string") return "unreachable";
  if (UNREACHABLE_CODES.has(code)) return "unreachable";
  return /CERT|SELF_SIGNED|UNABLE_TO|ALTNAME|SIGNATURE/.test(code) ? "certificate" : "protocol";
};

export const problemOfStatus = (statusCode: number | undefined): VpsRelayProblem =>
  statusCode === 401 || statusCode === 403 ? "unauthorized" : "protocol";
