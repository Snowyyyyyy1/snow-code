// @effect-diagnostics nodeBuiltinImport:off -- shares raw Node socket types across the VPS relay link boundary.
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import type * as NodeTls from "node:tls";

import {
  VPS_RELAY_QUIC_HEADER,
  VPS_RELAY_QUIC_OFFER,
  VpsRelayStreamAssignment,
  type VpsRelayProblem,
  type VpsRelaySettings,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";

export const DIAL_TIMEOUT_MS = 10_000;
export const ASSIGNMENT_LINE_LIMIT = 4_096;

export const decodeAssignment = Schema.decodeUnknownOption(
  Schema.fromJsonString(VpsRelayStreamAssignment),
);

/**
 * Reads up to the first newline of a stream that carries a line, then the client's TLS bytes. It
 * pauses the socket and hands over the line with whatever followed it. A longer line destroys the
 * socket. `head` holds bytes already read from it.
 */
export const readAssignmentLine = (
  socket: NodeNet.Socket,
  onLine: (line: Buffer, rest: Buffer) => void,
  head?: Buffer,
) => {
  let line = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    const newline = chunk.indexOf(0x0a);
    const part = newline < 0 ? chunk : chunk.subarray(0, newline);
    if (line.length + part.length > ASSIGNMENT_LINE_LIMIT) return socket.destroy();
    line = Buffer.concat([line, part]);
    if (newline < 0) return;
    socket.off("data", onData);
    socket.pause();
    onLine(line, chunk.subarray(newline + 1));
  };
  socket.on("data", onData);
  if (head !== undefined && head.length > 0) onData(head);
};

/** Whether a relay's `101` offers QUIC. Anything but the version this host speaks counts as no. */
export const quicOffered = (
  headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
): boolean => headers[VPS_RELAY_QUIC_HEADER] === VPS_RELAY_QUIC_OFFER;

/**
 * After a network switch or a wake, a link waits this long for any byte from the relay to its
 * probe before it counts as dead. libsignal waits 5 s after a network change.
 */
export const NETWORK_PROBE_MS = 5_000;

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
  /** Runs for each accepted upgrade, with whether the relay offered QUIC in it. */
  readonly onQuicOffer?: (offered: boolean) => void;
  readonly onClient: (socket: NodeStream.Duplex) => void;
  /** Runs when the relay says webhooks are held; it never opens streams. */
  readonly onHooksPending: (count: number) => void;
  /** Subscribes to network switches and wakes from sleep (`networkWatch.ts`); returns the unsubscribe. */
  readonly networkChanges?: (listener: () => void) => () => void;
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
