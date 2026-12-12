// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- node:https and the mux session run in Node callbacks; the Effect fiber owns this link only through its cleanup.
import * as NodeHttps from "node:https";
import * as NodeTls from "node:tls";

import {
  VPS_RELAY_AUTH_SCHEME,
  VPS_RELAY_MUX_MAX_LINKS,
  VPS_RELAY_MUX_PROTOCOL,
  VPS_RELAY_STREAM_PATH,
  type VpsRelayProblem,
  VpsRelayMuxReset,
} from "@t3tools/contracts";
import { MuxSession, type MuxStream } from "@t3tools/shared/relayMux";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";

import {
  DIAL_TIMEOUT_MS,
  NETWORK_PROBE_MS,
  decodeAssignment,
  problemOf,
  problemOfStatus,
  quicOffered,
  reconnectDelay,
  type RelayLinkInput,
} from "./relayLinkSupport.ts";
import { displayClientAddress, tagRelayRoute } from "./relayRoute.ts";

const KEEPALIVE_MS = 10_000;
const PING_INTERVAL_MS = 5_000;
const DEAD_AFTER_MS = 15_000;

const ignore = () => {};

/**
 * Hands a relay stream to the HTTP server, or refuses it. A stream keeps a no-op error listener, as
 * the pool and QUIC sockets do: a refusal, or a reset after the HTTP server let go of an upgraded
 * socket, would otherwise be an uncaught `error` that takes the whole server down.
 */
export const acceptMuxStream = (
  stream: MuxStream,
  bytes: Buffer,
  hostName: string,
  onClient: (stream: MuxStream) => void,
): void => {
  stream.on("error", ignore);
  const assignment = decodeAssignment(bytes.toString("utf8"));
  if (
    Option.isNone(assignment) ||
    assignment.value.serverName !== hostName ||
    assignment.value.mode !== "raw-http"
  ) {
    return stream.reset(VpsRelayMuxReset.Refused);
  }
  tagRelayRoute(stream, {
    kind: "relay",
    mode: "e2ee-http",
    clientAddress: displayClientAddress(assignment.value.clientAddress),
    keyExchange: undefined,
  });
  onClient(stream);
};

export interface MuxLinkHandlers {
  /** The relay does not know `snow-relay-mux/1`. Nothing was opened, so the caller may use the legacy pool. */
  readonly fallback: () => void;
  /** No link is left. `connected` says whether any link ever came up. */
  readonly fail: (problem: VpsRelayProblem, connected: boolean) => void;
}

/**
 * Keeps up to two mux links to the relay. The first decides whether the relay speaks mux; the
 * second is a standby that redials on its own, so one lost link never takes the host offline.
 * After a network switch or a wake, it pings each live link and closes one that stays silent for
 * `NETWORK_PROBE_MS`, drops dials begun on the old network, and dials at once. Returns its close.
 */
export const openMuxLink = (input: RelayLinkInput, handlers: MuxLinkHandlers): (() => void) => {
  const { relay } = input;
  const headers = { authorization: `${VPS_RELAY_AUTH_SCHEME} ${relay.secret}` };
  const sessions = new Set<MuxSession>();
  const pending = new Set<ReturnType<typeof NodeHttps.request>>();
  /** Dials dropped after a network change; their errors are expected and change nothing. */
  const abandoned = new WeakSet<ReturnType<typeof NodeHttps.request>>();
  let standbyTimer: ReturnType<typeof setTimeout> | undefined;
  let standbyAttempts = 0;
  let connected = false;
  let closed = false;

  const onNetworkChange = () => {
    if (closed) return;
    standbyAttempts = 0;
    clearTimeout(standbyTimer);
    standbyTimer = undefined;
    const stale = [...pending];
    pending.clear();
    for (const session of sessions) {
      session.probe(NETWORK_PROBE_MS, (answered) => {
        if (!answered) session.close();
      });
    }
    for (const request of stale) {
      abandoned.add(request);
      request.destroy();
    }
    if (sessions.size < VPS_RELAY_MUX_MAX_LINKS) dial();
  };
  const unsubscribe = input.networkChanges?.(onNetworkChange);

  const close = () => {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    clearTimeout(standbyTimer);
    for (const request of pending) request.destroy();
    for (const session of sessions) session.close();
  };
  const fail = (problem: VpsRelayProblem) => {
    if (closed) return;
    close();
    handlers.fail(problem, connected);
  };
  const report = (problem?: VpsRelayProblem) => input.onPoolChange(sessions.size, problem, "mux");

  const scheduleStandby = (problem: VpsRelayProblem) => {
    if (closed) return;
    report(problem);
    standbyAttempts += 1;
    standbyTimer ??= setTimeout(
      () => {
        standbyTimer = undefined;
        if (sessions.size < VPS_RELAY_MUX_MAX_LINKS && pending.size === 0) dial();
      },
      Duration.toMillis(reconnectDelay(standbyAttempts)),
    );
  };

  /** A dial or a live link failed: give up when it was the last one, else redial the standby. */
  const lost = (problem: VpsRelayProblem) =>
    sessions.size === 0 && pending.size === 0 ? fail(problem) : scheduleStandby(problem);

  const attach = (socket: NodeTls.TLSSocket, head: Buffer) => {
    // The relay's first PING can ride in the same record as the 101.
    if (head.length > 0) socket.unshift(head);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, KEEPALIVE_MS);
    const session = new MuxSession({
      socket,
      role: "host",
      limits: { pingIntervalMs: PING_INTERVAL_MS, deadAfterMs: DEAD_AFTER_MS },
      onHooksPending: input.onHooksPending,
      onStream: (stream, bytes) => acceptMuxStream(stream, bytes, relay.hostName, input.onClient),
      onClose: () => {
        sessions.delete(session);
        lost("unreachable");
      },
    });
    sessions.add(session);
    connected = true;
    standbyAttempts = 0;
    report();
    if (sessions.size < VPS_RELAY_MUX_MAX_LINKS) dial();
  };

  function dial() {
    if (closed) return;
    const request = NodeHttps.request(new URL(VPS_RELAY_STREAM_PATH, relay.endpoint), {
      method: "GET",
      agent: false,
      rejectUnauthorized: true,
      ca: input.ca,
      headers: { ...headers, connection: "Upgrade", upgrade: VPS_RELAY_MUX_PROTOCOL },
    });
    pending.add(request);
    const timeout = setTimeout(
      () => request.destroy(Object.assign(new Error("Mux dial timed out"), { code: "ETIMEDOUT" })),
      DIAL_TIMEOUT_MS,
    );
    const settle = () => {
      clearTimeout(timeout);
      pending.delete(request);
    };
    request.once("upgrade", (response, socket, head) => {
      settle();
      if (closed) return socket.destroy();
      if (
        !(socket instanceof NodeTls.TLSSocket) ||
        response.statusCode !== 101 ||
        response.headers.upgrade?.toLowerCase() !== VPS_RELAY_MUX_PROTOCOL
      ) {
        socket.destroy();
        return lost("protocol");
      }
      input.onQuicOffer?.(quicOffered(response.headers));
      attach(socket, head);
    });
    request.once("response", (response) => {
      settle();
      response.destroy();
      if (response.statusCode === 400 && !connected) {
        close();
        return handlers.fallback();
      }
      const problem = problemOfStatus(response.statusCode);
      if (problem === "unauthorized") return fail(problem);
      lost(problem);
    });
    request.once("error", (error) => {
      settle();
      if (!abandoned.has(request)) lost(problemOf(error));
    });
    request.once("close", settle);
    request.end();
  }

  dial();
  return close;
};
