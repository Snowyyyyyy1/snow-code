// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- node:https, ws, and their retry and heartbeat timers run in Node callbacks; the Effect fiber owns this link only through its cleanup.
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import type * as NodeTls from "node:tls";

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
export const POOL_SIZE = 6;
/** A relay that asks for more than this in one message is asking for a flood. */
const MAX_DEMAND = 32;
const STREAM_RETRY_MS = 2_000;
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
  const code = (error as { readonly code?: unknown } | null)?.code;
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

interface RelayLinkInput {
  readonly relay: VpsRelaySettings;
  readonly secureContext: NodeTls.SecureContext;
  readonly onConnected: () => void;
  readonly onClient: (socket: NodeTls.TLSSocket) => void;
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
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let connected = false;
  let closed = false;

  const later = (run: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      run();
    }, ms);
    timers.add(timer);
  };
  const close = () => {
    closed = true;
    for (const timer of timers) clearTimeout(timer);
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

  const awaitAssignment = (socket: NodeNet.Socket, head: Buffer) => {
    idle.add(socket);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, HEARTBEAT_MS);
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const newline = buffered.indexOf(0x0a);
      if (newline < 0) {
        if (buffered.length > ASSIGNMENT_LINE_LIMIT) socket.destroy();
        return;
      }
      socket.off("data", onData);
      socket.off("close", onIdleClose);
      socket.pause();
      idle.delete(socket);
      fill();
      const assignment = decodeAssignment(buffered.subarray(0, newline).toString("utf8"));
      if (Option.isNone(assignment) || assignment.value.serverName !== relay.hostName) {
        socket.destroy();
        return;
      }
      input.onClient(
        terminateRelayTls({
          raw: socket,
          initial: buffered.subarray(newline + 1),
          secureContext: input.secureContext,
          clientAddress: assignment.value.clientAddress,
        }),
      );
    };
    // A relay that drops idle streams at once must not turn the refill into a busy loop.
    const onIdleClose = () => {
      idle.delete(socket);
      if (!closed) later(fill, STREAM_RETRY_MS);
    };
    socket.on("data", onData);
    socket.on("close", onIdleClose);
    socket.on("error", () => {});
    if (head.length > 0) onData(head);
  };

  const openStream = () => {
    const request = NodeHttps.request(new URL(VPS_RELAY_STREAM_PATH, relay.endpoint), {
      method: "GET",
      agent: false,
      headers: {
        ...headers,
        connection: "Upgrade",
        upgrade: VPS_RELAY_STREAM_PROTOCOL,
      },
    });
    pending.add(request);
    const settle = () => {
      pending.delete(request);
    };
    request.on("upgrade", (_response, socket, head) => {
      settle();
      if (closed) return socket.destroy();
      awaitAssignment(socket as NodeNet.Socket, head);
    });
    request.on("response", (response) => {
      settle();
      response.resume();
      const problem = problemOfStatus(response.statusCode);
      if (problem === "unauthorized") return fail(problem);
      if (!closed) later(fill, STREAM_RETRY_MS);
    });
    request.on("error", () => {
      settle();
      if (!closed) later(fill, STREAM_RETRY_MS);
    });
    request.end();
  };

  function fill() {
    if (closed || !connected) return;
    for (let open = idle.size + pending.size; open < POOL_SIZE; open++) openStream();
  }

  const control = new NodeWS.WebSocket(new URL(VPS_RELAY_CONTROL_PATH, relay.endpoint), {
    headers,
    perMessageDeflate: false,
  });
  let alive = true;
  const heartbeat = setInterval(() => {
    if (!alive) return control.terminate();
    alive = false;
    control.ping();
  }, HEARTBEAT_MS);
  control.on("pong", () => {
    alive = true;
  });
  control.on("open", () => {
    connected = true;
    input.onConnected();
    fill();
  });
  control.on("message", (data, isBinary) => {
    if (isBinary) return;
    const message = decodeControlMessage(data.toString());
    if (Option.isNone(message) || message.value.type !== "demand") return;
    for (let index = 0; index < Math.min(message.value.count, MAX_DEMAND); index++) openStream();
  });
  control.on("unexpected-response", (_request, response) =>
    fail(problemOfStatus(response.statusCode)),
  );
  control.on("error", (error) => fail(problemOf(error)));
  control.on("close", () => fail("unreachable"));

  return close;
};

/**
 * One control connection and its pool, until either fails. Each idle pooled stream waits for one
 * assignment line, then becomes a client's TLS session on this host. The relay sees ciphertext.
 */
export const connectRelayLink = (input: RelayLinkInput) =>
  Effect.callback<never, VpsRelayDisconnectedError>((resume) =>
    Effect.sync(openRelayLink(input, (error) => resume(Effect.fail(error)))),
  );
