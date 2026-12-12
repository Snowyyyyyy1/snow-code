// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- the byte path is plain Node sockets by design.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import {
  VPS_RELAY_AUTH_SCHEME,
  VPS_RELAY_CONTROL_PATH,
  VPS_RELAY_MUX_MAX_LINKS,
  VPS_RELAY_MUX_MAX_STREAMS,
  VPS_RELAY_MUX_PROTOCOL,
  VPS_RELAY_QUIC_HEADER,
  VPS_RELAY_QUIC_OFFER,
  VPS_RELAY_STREAM_PATH,
  VPS_RELAY_STREAM_PROTOCOL,
  VpsRelayControlMessage,
  VpsRelayStreamAssignment,
} from "@t3tools/contracts";
import { MuxSession } from "@t3tools/shared/relayMux";
import * as Schema from "effect/Schema";
import { WebSocketServer, type WebSocket } from "ws";

import { ClientHelloBuffer } from "./clientHello.ts";
import { sha256, type RelayIdentity } from "./config.ts";
import { createHookRoutes } from "./hookRoutes.ts";
import { readProxyHeader } from "./proxyProtocol.ts";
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
  /** Streams one mux link carries. A host refuses a SYN past its own limit too. */
  readonly maxLinkStreams: number;
  /** A mux link gets a PING this often, and closes after `muxDeadAfterMs` of silence. */
  readonly muxPingIntervalMs: number;
  readonly muxDeadAfterMs: number;
  /** A mux stream that carries no byte either way this long is reset. */
  readonly streamIdleMs: number;
  /** `drain` waits this long for open streams before it closes the links. */
  readonly drainGraceMs: number;
}

export const DEFAULT_LIMITS: RelayLimits = {
  helloTimeoutMs: 10_000,
  maxHelloBytes: 16_384,
  maxWaitingClients: 64,
  waitTimeoutMs: 10_000,
  maxIdleStreams: 32,
  keepaliveIntervalMs: 30_000,
  maxLinkStreams: VPS_RELAY_MUX_MAX_STREAMS,
  muxPingIntervalMs: 20_000,
  muxDeadAfterMs: 60_000,
  streamIdleMs: 600_000,
  drainGraceMs: 8_000,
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
  /** Present when the L7 blind HTTP/WS relay listener (`listen.httpPort`) is enabled. */
  readonly httpPort?: number;
  /** Stops taking clients, tells every mux host to open no more streams, and closes after the grace period. */
  readonly drain: () => Promise<void>;
  readonly close: () => Promise<void>;
}

interface IdleStream {
  readonly socket: NodeStream.Duplex;
  readonly detach: () => void;
}

interface MuxLink {
  readonly id: number;
  readonly session: MuxSession;
}

interface WaitingClient {
  readonly assign: (stream: IdleStream) => void;
  readonly assignMux: (link: MuxLink) => void;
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
  readonly links: Set<MuxLink>;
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

const HTTP_HEADER_END = Buffer.from("\r\n\r\n");

const parseHttpRoutingHeaders = (
  headerBlock: string,
): { readonly hostName: string | null; readonly clientAddress: string | null } => {
  const lines = headerBlock.split("\r\n");
  let hostName: string | null = null;
  let realIp: string | null = null;
  let forwardedFor: string | null = null;

  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "host" && hostName === null && value.length > 0) {
      const stripped = value.startsWith("[")
        ? value.slice(1, value.indexOf("]") > 0 ? value.indexOf("]") : value.length)
        : value.split(":", 1)[0]!;
      hostName = stripped.trim().toLowerCase() || null;
    } else if (name === "x-real-ip" && realIp === null && value.length > 0) {
      realIp = value;
    } else if (name === "x-forwarded-for" && forwardedFor === null && value.length > 0) {
      forwardedFor = value.split(",", 1)[0]?.trim() || null;
    }
  }

  return { hostName, clientAddress: realIp ?? forwardedFor };
};

export const startRelay = async (options: RelayOptions): Promise<Relay> => {
  const limits: RelayLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const { log, relayName, quicTransport: quic } = options;
  /** Tells a host it may dial QUIC. The host needs nothing configured: it follows this line. */
  const quicOfferLine =
    quic === undefined ? "" : `${VPS_RELAY_QUIC_HEADER}: ${VPS_RELAY_QUIC_OFFER}\r\n`;
  const hosts = new Map<string, HostState>(
    options.hosts.map((entry) => [
      entry.name,
      { ...entry, control: null, links: new Set(), idle: [], waiting: [], demanded: 0 },
    ]),
  );
  const rawSockets = new Set<NodeNet.Socket>();
  const useProxyProtocol = options.listen.proxyProtocol === true;
  let linkSequence = 0;
  let closing = false;
  /** QUIC clients that asked for a stream or hold one: a drain waits for them like for mux links. */
  let quicBusy = 0;
  let onDrained: (() => void) | undefined;
  const settleDrain = () => {
    if (quicBusy === 0 && [...hosts.values()].every((entry) => entry.links.size === 0)) {
      onDrained?.();
    }
  };
  /** A host is reachable over its control socket, a mux link or a QUIC connection. */
  const isOnline = (host: HostState) =>
    host.control !== null || host.links.size > 0 || quic?.isUp(host.name) === true;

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

  /** The least loaded link that can open another stream. */
  const pickLink = (host: HostState): MuxLink | undefined => {
    let best: MuxLink | undefined;
    for (const link of host.links) {
      if (
        link.session.available &&
        (!best || link.session.streamCount < best.session.streamCount)
      ) {
        best = link;
      }
    }
    return best;
  };

  const notifyPending = (hostName: string, count: number) => {
    const host = hosts.get(hostName);
    if (count === 0 || !host) return;
    const link = [...host.links].findLast((candidate) => !candidate.session.closed);
    if (link) link.session.sendHooksPending(count);
    else if (host.control)
      host.control.socket.send(encodeControl({ type: "hooks-pending", count }));
    else return;
    log({ ev: "hooks-pending", host: hostName, count });
  };

  const requestStreams = (host: HostState) => {
    const missing = host.waiting.length - host.demanded;
    if (missing <= 0 || !host.control || host.links.size > 0) return;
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
    if (!isOnline(host)) {
      for (const client of host.waiting.splice(0)) client.drop("host-offline");
    }
    host.demanded = 0;
  };

  const serveWaiting = (host: HostState) => {
    for (let link = pickLink(host); link && host.waiting.length > 0; link = pickLink(host)) {
      host.waiting.shift()!.assignMux(link);
    }
  };

  const attachMux = (host: HostState, socket: NodeStream.Duplex, from: string | null) => {
    const link: MuxLink = {
      id: ++linkSequence,
      session: new MuxSession({
        socket,
        role: "relay",
        limits: {
          maxStreams: limits.maxLinkStreams,
          pingIntervalMs: limits.muxPingIntervalMs,
          deadAfterMs: limits.muxDeadAfterMs,
          streamIdleMs: limits.streamIdleMs,
        },
        onDrain: () => log({ ev: "link-drain", host: host.name, link: link.id }),
        onClose: (reason) => {
          host.links.delete(link);
          log({ ev: "link-down", host: host.name, link: link.id, reason, links: host.links.size });
          if (host.links.size === 0 && !host.control) takeOffline(host, reason);
          settleDrain();
        },
      }),
    };
    host.links.add(link);
    const surplus = Math.max(0, host.links.size - VPS_RELAY_MUX_MAX_LINKS);
    const silentFirst = [...host.links].toSorted(
      (a, b) => a.session.lastReceivedAt - b.session.lastReceivedAt,
    );
    for (const silent of silentFirst.slice(0, surplus)) {
      log({ ev: "link-evicted", host: host.name, link: silent.id });
      silent.session.close();
    }
    log({
      ev: "host-up",
      host: host.name,
      transport: "mux",
      link: link.id,
      from,
      links: host.links.size,
    });
    notifyPending(host.name, hooks.pendingCount(host.name));
    serveWaiting(host);
  };

  const attachControl = (host: HostState, socket: WebSocket, from: string | null) => {
    const link: ControlLink = { socket, alive: true };
    const previous = host.control;
    host.control = link;
    host.demanded = 0;
    previous?.socket.close(1000, "replaced");
    log({ ev: "host-up", host: host.name, transport: "pool", from, replaced: previous !== null });
    socket.on("error", ignore);
    socket.on("pong", () => {
      link.alive = true;
    });
    socket.on("close", () => {
      if (host.control !== link) return;
      host.control = null;
      if (host.links.size === 0) takeOffline(host, "control-closed");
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

  /** Behind a front proxy, agent connections come from the proxy. Its PROXY line names the peer. */
  const proxiedPeers = new Map<string, string>();
  const peerKey = (socket: NodeNet.Socket) => `${socket.remoteAddress}:${socket.remotePort}`;
  const peerOf = (socket: NodeNet.Socket) =>
    proxiedPeers.get(peerKey(socket)) ?? socket.remoteAddress ?? null;

  const onAgentUpgrade = (
    request: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
  ) => {
    socket.on("error", ignore);
    const path = (request.url ?? "").split("?")[0];
    const from = peerOf(request.socket);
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
    const protocol = request.headers.upgrade?.toLowerCase();
    if (head.length > 0) return refuse(socket, 400);
    if (protocol === VPS_RELAY_MUX_PROTOCOL && options.mux !== false) {
      if (closing) return refuse(socket, 503);
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${VPS_RELAY_MUX_PROTOCOL}\r\n${quicOfferLine}\r\n`,
      );
      request.socket.setNoDelay(true);
      request.socket.setKeepAlive(true, limits.keepaliveIntervalMs);
      return attachMux(host, socket, from);
    }
    if (protocol !== VPS_RELAY_STREAM_PROTOCOL) return refuse(socket, 400);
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
    let from = socket.remoteAddress ?? null;
    const hello = new ClientHelloBuffer(limits.maxHelloBytes);
    let phase: "proxy" | "hello" | "waiting" | "done" = useProxyProtocol ? "proxy" : "hello";
    let proxyBytes = Buffer.alloc(0);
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

    const assign = (
      stream: IdleStream,
      transport: "pool" | "quic" = "pool",
      onEnd: () => void = ignore,
    ) => {
      if (serverName === null) return;
      detach();
      stream.detach();
      const tunnel = stream.socket;
      // A write on a tunnel whose far end is gone raises EPIPE. Nothing else listens once piping starts.
      tunnel.on("error", ignore);
      if (transport === "quic") socket.setKeepAlive(true, limits.keepaliveIntervalMs);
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
        onEnd();
      };
      socket.once("close", finish);
      tunnel.once("close", finish);
    };

    const assignMux = (link: MuxLink) => {
      const host = waitingOn ?? hosts.get(serverName ?? "");
      if (serverName === null || !host) return;
      detach();
      const streamId = NodeCrypto.randomUUID();
      const tunnel = link.session.openStream(
        Buffer.from(encodeAssignment({ streamId, serverName, clientAddress: from })),
      );
      tunnel.on("error", ignore);
      tunnel.write(hello.received);
      socket.setKeepAlive(true, limits.keepaliveIntervalMs);
      socket.pipe(tunnel);
      tunnel.pipe(socket);
      log({
        ev: "client",
        result: "spliced",
        transport: "mux",
        sni: serverName,
        streamId,
        link: link.id,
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
          link: link.id,
          up: socket.bytesRead,
          down: socket.bytesWritten,
          rtt: link.session.measuredRtt === undefined ? null : Math.round(link.session.measuredRtt),
          ms: elapsedMs(startedAt),
        });
        serveWaiting(host);
      };
      socket.once("close", finish);
      tunnel.once("close", finish);
    };

    const client: WaitingClient = { assign, assignMux, drop };

    // The stream opens asynchronously, so the client waits like one queued for a pooled stream.
    // Any refusal sends it down the TCP path, which every host keeps ready.
    const routeViaQuic = (host: HostState, transport: QuicTransport) => {
      phase = "waiting";
      timer = setTimeout(() => drop("wait-timeout"), limits.waitTimeoutMs);
      quicBusy++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        quicBusy--;
        settleDrain();
      };
      void transport.open(host.name).then((tunnel) => {
        if (phase === "done" || closing) {
          tunnel?.destroy();
          if (phase !== "done") drop("relay-draining");
          return release();
        }
        if (!tunnel) {
          clearTimeout(timer);
          log({ ev: "quic-fallback", host: host.name });
          release();
          return routeViaTcp(host);
        }
        assign({ socket: tunnel, detach: ignore }, "quic", release);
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
        if (from !== null && from !== socket.remoteAddress) {
          const key = peerKey(socket);
          proxiedPeers.set(key, from);
          socket.once("close", () => proxiedPeers.delete(key));
        }
        agentServer.emit("connection", socket);
        return;
      }
      const host = hosts.get(serverName);
      if (!host) return drop("unknown-host");
      if (closing) return drop("relay-draining");
      if (quic?.isUp(host.name)) return routeViaQuic(host, quic);
      routeViaTcp(host);
    };

    /** The TCP path: a mux link when one is open, else a pooled stream, else queue for one. */
    const routeViaTcp = (host: HostState) => {
      if (closing) return drop("relay-draining");
      const link = pickLink(host);
      if (link) return assignMux(link);
      if (!isOnline(host)) return drop("host-offline");
      const stream = host.links.size === 0 ? host.idle.pop() : undefined;
      if (stream) return assign(stream);
      if (host.waiting.length >= limits.maxWaitingClients) return drop("queue-full");
      phase = "waiting";
      waitingOn = host;
      timer = setTimeout(() => drop("wait-timeout"), limits.waitTimeoutMs);
      host.waiting.push(client);
      log({ ev: "client-queued", host: host.name, waiting: host.waiting.length });
      requestStreams(host);
    };

    const onData = (received: Buffer) => {
      let chunk = received;
      if (phase === "proxy") {
        proxyBytes = Buffer.concat([proxyBytes, chunk]);
        const header = readProxyHeader(proxyBytes);
        if (header._tag === "Invalid") return drop("proxy-protocol");
        if (header._tag === "Incomplete") return;
        from = header.address ?? from;
        chunk = proxyBytes.subarray(header.length);
        proxyBytes = Buffer.alloc(0);
        phase = "hello";
        if (chunk.length === 0) return;
      }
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

  const acceptHttpClient = (socket: NodeNet.Socket) => {
    const startedAt = performance.now();
    let from = socket.remoteAddress ?? null;
    let buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let phase: "headers" | "waiting" | "done" = "headers";
    let serverName: string | null = null;
    let waitingOn: HostState | null = null;
    let timer = setTimeout(() => drop("http-header-timeout", 408), limits.helloTimeoutMs);

    const detach = () => {
      phase = "done";
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onClientGone);
      socket.off("close", onClientGone);
    };

    const drop = (result: string, status?: number) => {
      if (phase === "done") return;
      detach();
      if (status !== undefined && !socket.destroyed) {
        refuse(socket, status);
      } else {
        socket.destroy();
      }
      if (waitingOn) {
        const index = waitingOn.waiting.indexOf(client);
        if (index >= 0) waitingOn.waiting.splice(index, 1);
        waitingOn.demanded = Math.min(waitingOn.demanded, waitingOn.waiting.length);
      }
      log({
        ev: "http-client",
        result,
        host: serverName,
        from,
        headerBytes: buffered.length,
        ms: elapsedMs(startedAt),
      });
    };

    const assign = (
      stream: IdleStream,
      transport: "pool" | "quic" = "pool",
      onEnd: () => void = ignore,
    ) => {
      if (serverName === null) return;
      detach();
      stream.detach();
      const tunnel = stream.socket;
      tunnel.on("error", ignore);
      if (transport === "quic") socket.setKeepAlive(true, limits.keepaliveIntervalMs);
      const streamId = NodeCrypto.randomUUID();
      tunnel.write(
        `${encodeAssignment({ streamId, serverName, clientAddress: from, mode: "raw-http" })}\n`,
      );
      tunnel.write(buffered);
      socket.pipe(tunnel);
      tunnel.pipe(socket);
      log({
        ev: "http-client",
        result: "spliced",
        transport,
        host: serverName,
        streamId,
        from,
        waitedMs: elapsedMs(startedAt),
      });
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        socket.destroy();
        tunnel.destroy();
        onEnd();
      };
      socket.once("close", finish);
      tunnel.once("close", finish);
    };

    const assignMux = (link: MuxLink) => {
      const host = waitingOn ?? hosts.get(serverName ?? "");
      if (serverName === null || !host) return;
      detach();
      const streamId = NodeCrypto.randomUUID();
      const tunnel = link.session.openStream(
        Buffer.from(
          encodeAssignment({ streamId, serverName, clientAddress: from, mode: "raw-http" }),
        ),
      );
      tunnel.on("error", ignore);
      tunnel.write(buffered);
      socket.setKeepAlive(true, limits.keepaliveIntervalMs);
      socket.pipe(tunnel);
      tunnel.pipe(socket);
      log({
        ev: "http-client",
        result: "spliced",
        transport: "mux",
        host: serverName,
        streamId,
        link: link.id,
        from,
        waitedMs: elapsedMs(startedAt),
      });
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        socket.destroy();
        tunnel.destroy();
        serveWaiting(host);
      };
      socket.once("close", finish);
      tunnel.once("close", finish);
    };

    const client: WaitingClient = {
      assign,
      assignMux,
      drop: (result) => drop(result, result === "host-offline" ? 502 : 503),
    };

    const routeHttp = (host: HostState) => {
      if (closing) return drop("relay-draining", 503);
      const link = pickLink(host);
      if (link) return assignMux(link);
      if (!isOnline(host)) return drop("host-offline", 502);
      const stream = host.links.size === 0 ? host.idle.pop() : undefined;
      if (stream) return assign(stream);
      if (host.waiting.length >= limits.maxWaitingClients) return drop("queue-full", 503);
      phase = "waiting";
      waitingOn = host;
      timer = setTimeout(() => drop("wait-timeout", 504), limits.waitTimeoutMs);
      host.waiting.push(client);
      log({ ev: "client-queued", host: host.name, waiting: host.waiting.length });
      requestStreams(host);
    };

    const onData = (chunk: Buffer) => {
      if (phase !== "headers") return;
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      const headerEnd = buffered.indexOf(HTTP_HEADER_END);
      if (headerEnd < 0) {
        if (buffered.length > limits.maxHelloBytes) {
          return drop("http-header-too-large", 431);
        }
        return;
      }
      clearTimeout(timer);
      const headerText = buffered.subarray(0, headerEnd).toString("latin1");
      const parsed = parseHttpRoutingHeaders(headerText);
      if (parsed.clientAddress !== null) from = parsed.clientAddress;
      serverName = parsed.hostName;
      if (serverName === null) return drop("missing-host", 400);
      const host = hosts.get(serverName);
      if (!host) return drop("unknown-host", 404);
      routeHttp(host);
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
        from: peerOf(request.socket),
      });
      return null;
    },
    notifyPending,
    log,
  });
  const publicServer = NodeNet.createServer({ allowHalfOpen: true }, acceptClient);
  const httpServer =
    options.listen.httpPort === undefined
      ? undefined
      : NodeNet.createServer({ allowHalfOpen: true }, acceptHttpClient);
  const agentServer = NodeHttps.createServer(
    { key: options.tls.key, cert: options.tls.cert, minVersion: "TLSv1.3" },
    (request, response) => hooks.handle(request, response),
  );
  const controlServer = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  if (quic !== undefined) {
    controlServer.on("headers", (headers) => {
      headers.push(`${VPS_RELAY_QUIC_HEADER}: ${VPS_RELAY_QUIC_OFFER}`);
    });
  }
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
    if (httpServer !== undefined && options.listen.httpPort !== undefined) {
      const httpHost = options.listen.httpHost ?? "127.0.0.1";
      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(options.listen.httpPort, httpHost, () => {
          httpServer.off("error", reject);
          resolve();
        });
      });
    }
  } catch (error) {
    clearInterval(keepalive);
    publicServer.close();
    httpServer?.close();
    hooks.close();
    throw error;
  }
  const address = publicServer.address() as NodeNet.AddressInfo;
  const httpAddress = httpServer?.address() as NodeNet.AddressInfo | undefined;
  log({
    ev: "listen",
    host: options.listen.host,
    port: address.port,
    ...(httpAddress === undefined ? {} : { httpPort: httpAddress.port }),
    relayName,
    hosts: hosts.size,
  });

  const closeOnce = async () => {
    clearInterval(keepalive);
    const closed = new Promise<void>((resolve) => publicServer.close(() => resolve()));
    const httpClosed =
      httpServer === undefined
        ? Promise.resolve()
        : new Promise<void>((resolve) => httpServer.close(() => resolve()));
    for (const host of hosts.values()) {
      host.control?.socket.terminate();
      for (const link of host.links) link.session.close();
    }
    for (const socket of rawSockets) socket.destroy();
    controlServer.close();
    await Promise.all([closed, httpClosed]);
    await quic?.close();
    hooks.close();
  };
  let closeRun: Promise<void> | undefined;
  const close = () => (closeRun ??= closeOnce());

  return {
    port: address.port,
    ...(httpAddress === undefined ? {} : { httpPort: httpAddress.port }),
    drain: async () => {
      if (closing) return;
      closing = true;
      publicServer.close();
      httpServer?.close();
      if (quicBusy > 0 || [...hosts.values()].some((host) => host.links.size > 0)) {
        const gone = new Promise<void>((resolve) => {
          onDrained = resolve;
        });
        for (const host of hosts.values()) {
          for (const link of host.links) link.session.drain();
        }
        log({ ev: "drain", graceMs: limits.drainGraceMs });
        await Promise.race([
          gone,
          new Promise((resolve) => setTimeout(resolve, limits.drainGraceMs)),
        ]);
      }
      await close();
    },
    close,
  };
};
