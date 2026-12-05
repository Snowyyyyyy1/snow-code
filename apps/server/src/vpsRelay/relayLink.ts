// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- node:https, ws, and their retry and heartbeat timers run in Node callbacks; the Effect fiber owns this link only through its cleanup.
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
  type VpsRelaySettings,
  VpsRelayStreamAssignment,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { terminateRelayTls } from "./relayTls.ts";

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
const DIAL_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 30_000;
const ASSIGNMENT_LINE_LIMIT = 4_096;

/** Waits before the next dial: doubling from one second to a 30 second cap. */
export const reconnectDelay = (attempt: number): Duration.Duration =>
  Duration.millis(Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt - 1)));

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

const problemOf = (error: unknown): VpsRelayProblem => {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (typeof code !== "string") return "unreachable";
  if (UNREACHABLE_CODES.has(code)) return "unreachable";
  return /CERT|SELF_SIGNED|UNABLE_TO|ALTNAME|SIGNATURE/.test(code) ? "certificate" : "protocol";
};

const problemOfStatus = (statusCode: number | undefined): VpsRelayProblem =>
  statusCode === 401 || statusCode === 403 ? "unauthorized" : "protocol";

const decodeControlMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(VpsRelayControlMessage),
);
const decodeAssignment = Schema.decodeUnknownOption(
  Schema.fromJsonString(VpsRelayStreamAssignment),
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

interface RelayLinkInput {
  readonly relay: VpsRelaySettings;
  readonly secureContext: NodeTls.SecureContext;
  /** Trust anchor for the relay's own certificate. Unset, the system store decides; tests pass a private one. */
  readonly ca?: string;
  readonly onPoolChange: (idleStreams: number, problem?: VpsRelayProblem) => void;
  readonly onStreamOpen?: () => void;
  readonly onClient: (socket: NodeTls.TLSSocket) => void;
  /** Runs when the relay says webhooks are held; it never opens streams. */
  readonly onHooksPending: (count: number) => void;
}

/** Opens the link and returns its close; `onDisconnect` runs once unless close runs first. */
const openRelayLink = (
  input: RelayLinkInput,
  onDisconnect: (error: VpsRelayDisconnectedError) => void,
): (() => void) => {
  const { relay } = input;
  const headers = { authorization: `${VPS_RELAY_AUTH_SCHEME} ${relay.secret}` };
  const idle = new Set<NodeNet.Socket>();
  const pending = new Set<ReturnType<typeof NodeHttps.request>>();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let connected = false;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(retry);
    clearInterval(heartbeat);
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
  const reportPool = () => input.onPoolChange(idle.size, streamProblem);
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
    let line = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      const newline = chunk.indexOf(0x0a);
      const part = newline < 0 ? chunk : chunk.subarray(0, newline);
      if (line.length + part.length > ASSIGNMENT_LINE_LIMIT) return socket.destroy();
      line = Buffer.concat([line, part]);
      if (newline < 0) return;

      socket.off("data", onData);
      socket.off("close", onIdleClose);
      socket.pause();
      idle.delete(socket);
      const assignment = decodeAssignment(line.toString("utf8"));
      if (Option.isNone(assignment) || assignment.value.serverName !== relay.hostName) {
        socket.destroy();
        return retryPool("protocol");
      }
      reportPool();
      fill();
      input.onClient(
        terminateRelayTls({
          raw: socket,
          initial: chunk.subarray(newline + 1),
          secureContext: input.secureContext,
          clientAddress: assignment.value.clientAddress,
        }),
      );
    };
    const onIdleClose = () => {
      idle.delete(socket);
      retryPool("unreachable");
    };
    socket.on("data", onData);
    socket.once("close", onIdleClose);
    socket.on("error", () => {});
    if (head.length > 0) onData(head);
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
 * One control connection and its pool, until either fails. Each idle pooled stream waits for one
 * assignment line, then becomes a client's TLS session on this host. The relay sees ciphertext.
 */
export const connectRelayLink = (input: RelayLinkInput) =>
  Effect.callback<never, VpsRelayDisconnectedError>((resume) => {
    const close = openRelayLink(input, (error) => resume(Effect.fail(error)));
    return Effect.sync(close);
  });
