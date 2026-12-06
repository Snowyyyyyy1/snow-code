// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - the byte path is plain Node sockets by design.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import {
  VPS_RELAY_AUTH_SCHEME,
  VPS_RELAY_CONTROL_PATH,
  VPS_RELAY_STREAM_PATH,
  VPS_RELAY_STREAM_PROTOCOL,
  VpsRelayControlMessage,
  VpsRelayStreamAssignment,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { WebSocketServer, type WebSocket } from "ws";

import { ClientHelloBuffer } from "./clientHello.ts";
import { sha256, type RelayIdentity } from "./config.ts";
import { createHookRoutes } from "./hookRoutes.ts";
import type { QuicTransport } from "./quicSidecar.ts";

const encodeAssignment = Schema.encodeSync(Schema.fromJsonString(VpsRelayStreamAssignment));
const encodeControl = Schema.encodeSync(Schema.fromJsonString(VpsRelayControlMessage));

export interface RelayLimits {
  /** A client must finish its ClientHello within this time. */
  readonly helloTimeoutMs: number;
  /** Bytes a client may send before it is spliced to a host. */
  readonly maxHelloBytes: number;
  /** Per host: clients queued while no stream is idle. */
  readonly maxWaitingClients: number;
  readonly waitTimeoutMs: number;
  /** Per host: idle pooled streams. */
  readonly maxIdleStreams: number;
  /** Control sockets get a ping, agent TCP connections a keepalive probe, at this interval. */
  readonly keepaliveIntervalMs: number;
}

export const DEFAULT_LIMITS: RelayLimits = {
  helloTimeoutMs: 10_000,
  maxHelloBytes: 16_384,
  maxWaitingClients: 64,
  waitTimeoutMs: 10_000,
  maxIdleStreams: 32,
  keepaliveIntervalMs: 30_000,
};

/** Metadata only: never payload bytes or secrets. */
export type RelayLogEvent = { readonly ev: string } & Readonly<Record<string, unknown>>;

export interface RelayOptions extends RelayIdentity {
  readonly limits?: Partial<RelayLimits>;
  /** Preferred path to a host that holds a QUIC connection. Absent, every client takes a TCP stream. */
  readonly quicTransport?: QuicTransport;
  readonly log: (event: RelayLogEvent) => void;
}

export interface Relay {
  readonly port: number;
  readonly close: () => Promise<void>;
}

interface IdleStream {
  readonly socket: NodeStream.Duplex;
  readonly detach: () => void;
}

interface WaitingClient {
  readonly assign: (stream: IdleStream) => void;
  readonly drop: (result: string) => void;
}

interface ControlLink {
  readonly socket: WebSocket;
  alive: boolean;
}

interface HostState {
  readonly name: string;
  readonly secretSha256: Buffer;
  control: ControlLink | null;
  readonly idle: Array<IdleStream>;
  readonly waiting: Array<WaitingClient>;
  /** Streams asked for on the control socket and not yet arrived. Never above `waiting.length`. */
  demanded: number;
}

type Authentication =
  | { readonly _tag: "Accepted"; readonly host: HostState }
  | { readonly _tag: "Rejected"; readonly reason: "missing" | "scheme" | "secret" };

const ignore = () => {};
const elapsedMs = (since: number) => Math.round(performance.now() - since);

const refuse = (socket: NodeStream.Duplex, status: number) => {
  const challenge = status === 401 ? `WWW-Authenticate: ${VPS_RELAY_AUTH_SCHEME}\r\n` : "";
  socket.end(
    `HTTP/1.1 ${status} ${NodeHttp.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n${challenge}\r\n`,
  );
};

export const startRelay = async (options: RelayOptions): Promise<Relay> => {
  const limits: RelayLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const { log, relayName, quicTransport: quic } = options;
  const hosts = new Map<string, HostState>(
    options.hosts.map((entry) => [
      entry.name,
      { ...entry, control: null, idle: [], waiting: [], demanded: 0 },
    ]),
  );
  const rawSockets = new Set<NodeNet.Socket>();

  const authenticate = (header: string | undefined): Authentication => {
    if (!header) return { _tag: "Rejected", reason: "missing" };
    const space = header.indexOf(" ");
    const scheme = space < 0 ? header : header.slice(0, space);
    if (scheme.toLowerCase() !== VPS_RELAY_AUTH_SCHEME.toLowerCase()) {
      return { _tag: "Rejected", reason: "scheme" };
    }
    const digest = sha256(header.slice(space + 1).trim());
    let match: HostState | undefined;
    for (const host of hosts.values()) {
      if (NodeCrypto.timingSafeEqual(host.secretSha256, digest)) match = host;
    }
    return match ? { _tag: "Accepted", host: match } : { _tag: "Rejected", reason: "secret" };
  };

  const notifyPending = (hostName: string, count: number) => {
    const host = hosts.get(hostName);
    if (count === 0 || !host?.control) return;
    host.control.socket.send(encodeControl({ type: "hooks-pending", count }));
    log({ ev: "hooks-pending", host: hostName, count });
  };

  const requestStreams = (host: HostState) => {
    const missing = host.waiting.length - host.demanded;
    if (missing <= 0 || !host.control) return;
    host.demanded += missing;
    host.control.socket.send(encodeControl({ type: "demand", count: missing }));
    log({ ev: "demand", host: host.name, count: missing });
  };

  const takeOffline = (host: HostState, reason: string) => {
    log({
      ev: "host-down",
      host: host.name,
      reason,
      idle: host.idle.length,
      waiting: host.waiting.length,
    });
    for (const stream of host.idle.splice(0)) {
      stream.detach();
      stream.socket.destroy();
    }
    for (const client of host.waiting.splice(0)) client.drop("host-offline");
    host.demanded = 0;
  };

  const attachControl = (host: HostState, socket: WebSocket, from: string | null) => {
    const link: ControlLink = { socket, alive: true };
    const previous = host.control;
    host.control = link;
    host.demanded = 0;
    previous?.socket.close(1000, "replaced");
    log({ ev: "host-up", host: host.name, from, replaced: previous !== null });
    socket.on("error", ignore);
    socket.on("pong", () => {
      link.alive = true;
    });
    socket.on("close", () => {
      if (host.control !== link) return;
      host.control = null;
      takeOffline(host, "control-closed");
    });
    requestStreams(host);
    notifyPending(host.name, hooks.pendingCount(host.name));
  };

  const offerStream = (host: HostState, socket: NodeStream.Duplex) => {
    const onData = () => {
      log({ ev: "stream-violation", host: host.name });
      socket.destroy();
    };
    const onGone = () => {
      const index = host.idle.indexOf(stream);
      if (index >= 0) host.idle.splice(index, 1);
      socket.destroy();
    };
    const stream: IdleStream = {
      socket,
      detach: () => {
        socket.off("data", onData);
        socket.off("end", onGone);
        socket.off("close", onGone);
      },
    };
    // A pooled stream carries nothing until assigned; reading it notices a host that hung up.
    socket.on("data", onData);
    socket.once("end", onGone);
    socket.once("close", onGone);

    host.demanded = Math.max(0, host.demanded - 1);
    const client = host.waiting.shift();
    if (client) return client.assign(stream);
    host.idle.push(stream);
    log({ ev: "stream-idle", host: host.name, idle: host.idle.length });
  };

  const onAgentUpgrade = (
    request: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
  ) => {
    socket.on("error", ignore);
    const path = (request.url ?? "").split("?")[0];
    const from = request.socket.remoteAddress ?? null;
    const auth = authenticate(request.headers.authorization);
    if (auth._tag === "Rejected") {
      log({ ev: "agent-reject", reason: auth.reason, path, from });
      return refuse(socket, 401);
    }
    const host = auth.host;
    if (path === VPS_RELAY_CONTROL_PATH) {
      return controlServer.handleUpgrade(request, socket, head, (ws) =>
        attachControl(host, ws, from),
      );
    }
    if (path !== VPS_RELAY_STREAM_PATH) return refuse(socket, 404);
    if (request.headers.upgrade?.toLowerCase() !== VPS_RELAY_STREAM_PROTOCOL || head.length > 0) {
      return refuse(socket, 400);
    }
    if (host.waiting.length === 0 && host.idle.length >= limits.maxIdleStreams) {
      return refuse(socket, 429);
    }
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${VPS_RELAY_STREAM_PROTOCOL}\r\n\r\n`,
    );
    offerStream(host, socket);
  };

  const acceptClient = (socket: NodeNet.Socket) => {
    const startedAt = performance.now();
    const from = socket.remoteAddress ?? null;
    const hello = new ClientHelloBuffer(limits.maxHelloBytes);
    let phase: "hello" | "waiting" | "done" = "hello";
    let serverName: string | null = null;
    let helloBytes = 0;
    let waitingOn: HostState | null = null;
    let timer = setTimeout(() => drop("hello-timeout"), limits.helloTimeoutMs);

    const detach = () => {
      phase = "done";
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onClientGone);
      socket.off("close", onClientGone);
    };

    const drop = (result: string) => {
      if (phase === "done") return;
      detach();
      socket.destroy();
      if (waitingOn) {
        const index = waitingOn.waiting.indexOf(client);
        if (index >= 0) waitingOn.waiting.splice(index, 1);
        waitingOn.demanded = Math.min(waitingOn.demanded, waitingOn.waiting.length);
      }
      log({ ev: "client", result, sni: serverName, from, helloBytes, ms: elapsedMs(startedAt) });
    };

    const assign = (stream: IdleStream, transport: "pool" | "quic" = "pool") => {
      if (serverName === null) return;
      detach();
      stream.detach();
      const tunnel = stream.socket;
      const streamId = NodeCrypto.randomUUID();
      tunnel.write(`${encodeAssignment({ streamId, serverName, clientAddress: from })}\n`);
      tunnel.write(hello.received);
      socket.pipe(tunnel);
      tunnel.pipe(socket);
      log({
        ev: "client",
        result: "spliced",
        transport,
        sni: serverName,
        streamId,
        from,
        helloBytes,
        waitedMs: elapsedMs(startedAt),
      });
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        socket.destroy();
        tunnel.destroy();
        log({
          ev: "splice-end",
          sni: serverName,
          streamId,
          up: socket.bytesRead,
          down: socket.bytesWritten,
          ms: elapsedMs(startedAt),
        });
      };
      socket.once("close", finish);
      tunnel.once("close", finish);
    };

    const client: WaitingClient = { assign, drop };

    // The stream opens asynchronously, so the client waits like one queued for a pooled stream.
    // Any refusal sends it down the pool path, which every host keeps ready.
    const routeViaQuic = (host: HostState, transport: QuicTransport) => {
      phase = "waiting";
      timer = setTimeout(() => drop("wait-timeout"), limits.waitTimeoutMs);
      void transport.open(host.name).then((tunnel) => {
        if (phase === "done") return tunnel?.destroy();
        if (!tunnel) {
          clearTimeout(timer);
          log({ ev: "quic-fallback", host: host.name });
          return routeViaPool(host);
        }
        assign({ socket: tunnel, detach: ignore }, "quic");
      });
    };

    const route = () => {
      clearTimeout(timer);
      if (serverName === null) return drop("no-sni");
      if (serverName === relayName) {
        detach();
        socket.pause();
        socket.setKeepAlive(true, limits.keepaliveIntervalMs);
        socket.unshift(hello.received);
        agentServer.emit("connection", socket);
        return;
      }
      const host = hosts.get(serverName);
      if (!host) return drop("unknown-host");
      if (!host.control) return drop("host-offline");
      if (quic?.isUp(host.name)) return routeViaQuic(host, quic);
      routeViaPool(host);
    };

    const routeViaPool = (host: HostState) => {
      if (!host.control) return drop("host-offline");
      const stream = host.idle.pop();
      if (stream) return assign(stream);
      if (host.waiting.length >= limits.maxWaitingClients) return drop("queue-full");
      phase = "waiting";
      waitingOn = host;
      timer = setTimeout(() => drop("wait-timeout"), limits.waitTimeoutMs);
      host.waiting.push(client);
      requestStreams(host);
    };

    const onData = (chunk: Buffer) => {
      const state = hello.push(chunk);
      if (state._tag === "Invalid") return drop(state.reason);
      if (state._tag === "Complete" && phase === "hello") {
        serverName = state.serverName;
        helloBytes = state.helloBytes;
        route();
      }
    };
    const onClientGone = () => drop("client-closed");

    rawSockets.add(socket);
    socket.once("close", () => rawSockets.delete(socket));
    socket.on("error", ignore);
    socket.setNoDelay(true);
    socket.on("data", onData);
    socket.once("end", onClientGone);
    socket.once("close", onClientGone);
  };

  const hooks = createHookRoutes({
    databaseFile: options.hooks.databaseFile,
    hostNames: new Set(hosts.keys()),
    authorize: (request) => {
      const auth = authenticate(request.headers.authorization);
      if (auth._tag === "Accepted") return auth.host.name;
      log({
        ev: "agent-reject",
        reason: auth.reason,
        path: (request.url ?? "").split("?", 1)[0],
        from: request.socket.remoteAddress ?? null,
      });
      return null;
    },
    notifyPending,
    log,
  });
  const publicServer = NodeNet.createServer({ allowHalfOpen: true }, acceptClient);
  const agentServer = NodeHttps.createServer(
    { key: options.tls.key, cert: options.tls.cert, minVersion: "TLSv1.3" },
    (request, response) => hooks.handle(request, response),
  );
  const controlServer = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  agentServer.on("upgrade", onAgentUpgrade);
  agentServer.on("tlsClientError", (error: NodeJS.ErrnoException) =>
    log({ ev: "agent-tls-error", code: error.code ?? "unknown" }),
  );

  const keepalive = setInterval(() => {
    for (const host of hosts.values()) {
      const link = host.control;
      if (!link) continue;
      if (!link.alive) {
        link.socket.terminate();
        continue;
      }
      link.alive = false;
      link.socket.ping();
    }
  }, limits.keepaliveIntervalMs);

  try {
    await new Promise<void>((resolve, reject) => {
      publicServer.once("error", reject);
      publicServer.listen(options.listen.port, options.listen.host, () => {
        publicServer.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    clearInterval(keepalive);
    hooks.close();
    throw error;
  }
  const address = publicServer.address() as NodeNet.AddressInfo;
  log({
    ev: "listen",
    host: options.listen.host,
    port: address.port,
    relayName,
    hosts: hosts.size,
  });

  return {
    port: address.port,
    close: async () => {
      clearInterval(keepalive);
      const closed = new Promise<void>((resolve) => publicServer.close(() => resolve()));
      for (const host of hosts.values()) host.control?.socket.terminate();
      for (const socket of rawSockets) socket.destroy();
      controlServer.close();
      await closed;
      await quic?.close();
      hooks.close();
    },
  };
};
