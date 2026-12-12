// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- node:https, ws, and their retry and heartbeat timers run in Node callbacks; the Effect fiber owns this link only through its cleanup.
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  VPS_RELAY_AUTH_SCHEME,
  VPS_RELAY_CONTROL_PATH,
  VPS_RELAY_STREAM_PATH,
  VPS_RELAY_STREAM_PROTOCOL,
  VpsRelayControlMessage,
  VpsRelayProblem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { openMuxLink } from "./muxRelayLink.ts";
import {
  ASSIGNMENT_LINE_LIMIT,
  DIAL_TIMEOUT_MS,
  NETWORK_PROBE_MS,
  decodeAssignment,
  problemOf,
  problemOfStatus,
  quicOffered,
  readAssignmentLine,
  type RelayLinkInput,
} from "./relayLinkSupport.ts";
import { displayClientAddress, tagRelayRoute } from "./relayRoute.ts";

export class VpsRelayDisconnectedError extends Schema.TaggedError<VpsRelayDisconnectedError>()(
  "VpsRelayDisconnectedError",
  { problem: VpsRelayProblem, connected: Schema.Boolean },
) {
  override get message(): string {
    return `The VPS relay link closed (${this.problem}).`;
  }
}

/** Idle streams kept open: R0c saw a browser open six connections at once. */
const POOL_SIZE = 6;
/** Total idle and dialing streams; matches the relay's own per-host idle ceiling. */
const MAX_STREAMS = 32;
const STREAM_RETRY_MS = 2_000;
const HEARTBEAT_MS = 15_000;

const decodeControlMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(VpsRelayControlMessage),
);

/** Reads one control frame: stream demand grows the pool, held webhooks wake the drain. */
const controlMessageAction = (
  data: string,
  actions: {
    readonly openStreams: (count: number) => void;
    readonly hooksPending: (count: number) => void;
  },
): void => {
  const message = decodeControlMessage(data);
  if (Option.isNone(message)) return;
  if (message.value.type === "hooks-pending") {
    actions.hooksPending(message.value.count);
    return;
  }
  actions.openStreams(message.value.count);
};

/** The legacy transport: a control WebSocket and a pool of idle streams. */
const openPoolLink = (
  input: RelayLinkInput,
  onDisconnect: (error: VpsRelayDisconnectedError) => void,
): (() => void) => {
  const { relay } = input;
  const headers = { authorization: `${VPS_RELAY_AUTH_SCHEME} ${relay.secret}` };
  const idle = new Set<NodeNet.Socket>();
  const pending = new Set<ReturnType<typeof NodeHttps.request>>();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let probe: ReturnType<typeof setTimeout> | undefined;
  let connected = false;
  let closed = false;

  // After a network switch or a wake, the control socket gets one ping instead of the heartbeat's
  // 15 s; silence closes the link, and the caller redials.
  const unsubscribe = input.networkChanges?.(() => {
    if (closed || !connected || probe !== undefined) return;
    alive = false;
    control.ping();
    probe = setTimeout(() => {
      probe = undefined;
      if (!alive) control.terminate();
    }, NETWORK_PROBE_MS);
  });

  const close = () => {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    clearTimeout(retry);
    clearInterval(heartbeat);
    clearTimeout(probe);
    for (const request of pending) request.destroy();
    for (const socket of idle) socket.destroy();
    control.terminate();
  };
  const fail = (problem: VpsRelayProblem) => {
    if (closed) return;
    close();
    onDisconnect(new VpsRelayDisconnectedError({ problem, connected }));
  };

  let streamProblem: VpsRelayProblem | undefined;
  const reportPool = () => input.onPoolChange(idle.size, streamProblem, "pool");
  const retryPool = (problem: VpsRelayProblem) => {
    if (closed) return;
    streamProblem = problem;
    reportPool();
    retry ??= setTimeout(() => {
      retry = undefined;
      fill();
    }, STREAM_RETRY_MS);
  };

  const awaitAssignment = (socket: NodeNet.Socket, head: Buffer) => {
    idle.add(socket);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, HEARTBEAT_MS);
    const onIdleClose = () => {
      idle.delete(socket);
      retryPool("unreachable");
    };
    socket.once("close", onIdleClose);
    socket.on("error", () => {});
    readAssignmentLine(
      socket,
      (line, rest) => {
        socket.off("close", onIdleClose);
        idle.delete(socket);
        const assignment = decodeAssignment(line.toString("utf8"));
        if (
          Option.isNone(assignment) ||
          assignment.value.serverName !== relay.hostName ||
          assignment.value.mode !== "raw-http"
        ) {
          socket.destroy();
          return retryPool("protocol");
        }
        reportPool();
        fill();
        if (rest.length > 0) socket.unshift(rest);
        tagRelayRoute(socket, {
          kind: "relay",
          mode: "e2ee-http",
          clientAddress: displayClientAddress(assignment.value.clientAddress),
          keyExchange: undefined,
        });
        input.onClient(socket);
      },
      head,
    );
    if (idle.has(socket)) reportPool();
  };

  const openStream = () => {
    input.onStreamOpen?.();
    const request = NodeHttps.request(new URL(VPS_RELAY_STREAM_PATH, relay.endpoint), {
      method: "GET",
      agent: false,
      rejectUnauthorized: true,
      ca: input.ca,
      headers: {
        ...headers,
        connection: "Upgrade",
        upgrade: VPS_RELAY_STREAM_PROTOCOL,
      },
    });
    pending.add(request);
    const timeout = setTimeout(
      () =>
        request.destroy(
          Object.assign(new Error("Stream dial timed out"), {
            code: "ETIMEDOUT",
          }),
        ),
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
        response.headers.upgrade?.toLowerCase() !== VPS_RELAY_STREAM_PROTOCOL
      ) {
        socket.destroy();
        return retryPool("protocol");
      }
      streamProblem = undefined;
      awaitAssignment(socket, head);
    });
    request.once("response", (response) => {
      settle();
      response.destroy();
      const problem = problemOfStatus(response.statusCode);
      if (problem === "unauthorized") return fail(problem);
      retryPool(problem);
    });
    request.once("error", (error) => {
      settle();
      retryPool(problemOf(error));
    });
    request.once("close", settle);
    request.end();
  };

  function fill() {
    if (closed || !connected || retry !== undefined) return;
    for (let open = idle.size + pending.size; open < POOL_SIZE; open++) openStream();
  }

  const control = new NodeWS.WebSocket(new URL(VPS_RELAY_CONTROL_PATH, relay.endpoint), {
    headers,
    handshakeTimeout: DIAL_TIMEOUT_MS,
    maxPayload: ASSIGNMENT_LINE_LIMIT,
    perMessageDeflate: false,
    rejectUnauthorized: true,
    ca: input.ca,
  });
  let alive = true;
  control.on("pong", () => {
    alive = true;
  });
  control.once("upgrade", (response) => input.onQuicOffer?.(quicOffered(response.headers)));
  control.once("open", () => {
    connected = true;
    reportPool();
    fill();
    heartbeat = setInterval(() => {
      if (!alive) return control.terminate();
      alive = false;
      control.ping();
    }, HEARTBEAT_MS);
  });
  control.on("message", (data, isBinary) => {
    if (closed || isBinary) return;
    controlMessageAction(data.toString(), {
      openStreams: (count) => {
        for (let index = 0; index < count && idle.size + pending.size < MAX_STREAMS; index++)
          openStream();
      },
      hooksPending: input.onHooksPending,
    });
  });
  control.on("unexpected-response", (_request, response) => {
    response.destroy();
    fail(problemOfStatus(response.statusCode));
  });
  control.on("error", (error) => fail(problemOf(error)));
  control.on("close", () => fail("unreachable"));

  return close;
};

/**
 * Tries the mux transport first. A relay that answers 400 to it predates mux, and the link falls
 * back to the control WebSocket and stream pool. Runs until the link fails for good.
 */
const openRelayLink = (
  input: RelayLinkInput,
  onDisconnect: (error: VpsRelayDisconnectedError) => void,
): (() => void) => {
  let closed = false;
  let closeActive = () => {};
  closeActive = openMuxLink(input, {
    fallback: () => {
      if (!closed) closeActive = openPoolLink(input, onDisconnect);
    },
    fail: (problem, connected) => {
      if (!closed) onDisconnect(new VpsRelayDisconnectedError({ problem, connected }));
    },
  });
  return () => {
    closed = true;
    closeActive();
  };
};

/**
 * One relay link until it fails. A client's TLS session on this host rides on a stream the relay
 * opens, or on an idle pooled stream with a relay that predates mux. The relay sees ciphertext.
 */
export const connectRelayLink = (input: RelayLinkInput) =>
  Effect.callback<never, VpsRelayDisconnectedError>((resume) => {
    const close = openRelayLink(input, (error) => resume(Effect.fail(error)));
    return Effect.sync(close);
  });
