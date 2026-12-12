// oxlint-disable effecttsgo/node-builtin-import -- drives the relay over real loopback sockets.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import {
  VPS_RELAY_AUTH_SCHEME,
  VPS_RELAY_CONTROL_PATH,
  VPS_RELAY_STREAM_PATH,
  VPS_RELAY_STREAM_PROTOCOL,
  VpsRelayControlMessage,
  VpsRelayStreamAssignment,
} from "@t3tools/contracts";
import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import * as Schema from "effect/Schema";
import WebSocket, { WebSocketServer } from "ws";

import { sha256 } from "../src/config.ts";
import type { QuicTransport } from "../src/quicSidecar.ts";
import { startRelay, type Relay, type RelayLimits, type RelayLogEvent } from "../src/relay.ts";
import { TEST_IDENTITIES } from "./certificates.ts";

const decodeAssignment = Schema.decodeUnknownSync(Schema.fromJsonString(VpsRelayStreamAssignment));
const decodeControl = Schema.decodeUnknownSync(Schema.fromJsonString(VpsRelayControlMessage));

const ignore = () => {};

export interface Identity {
  readonly name: string;
  readonly key: string;
  readonly cert: string;
}

export const SECRETS = {
  mini: "mini-secret-0123456789abcdefghijklmnopqrstuv",
  mbp: "mbp-secret-0123456789abcdefghijklmnopqrstuvw",
} as const;

export const pinOfCertificate = (der: Buffer | string) =>
  hostKeyPinFromSpkiDer(
    new NodeCrypto.X509Certificate(der).publicKey.export({ type: "spki", format: "der" }),
  );

/** Resolves `when` once `check` holds. Fixtures call `notify` whenever the state `check` reads changes. */
export class Watch {
  readonly #waiters = new Set<() => void>();
  readonly notify = () => {
    for (const run of this.#waiters) run();
  };

  when(check: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const run = () => {
        if (!check()) return;
        this.#waiters.delete(run);
        resolve();
      };
      this.#waiters.add(run);
      run();
    });
  }
}

/** Relay log events, awaitable. Create the wait before the action that causes the event. */
export class EventLog {
  readonly events: Array<RelayLogEvent> = [];
  readonly #waiters = new Set<{
    match: (event: RelayLogEvent) => boolean;
    resolve: (event: RelayLogEvent) => void;
  }>();

  readonly push = (event: RelayLogEvent) => {
    this.events.push(event);
    for (const waiter of this.#waiters) {
      if (!waiter.match(event)) continue;
      this.#waiters.delete(waiter);
      waiter.resolve(event);
    }
  };

  next(match: (event: RelayLogEvent) => boolean): Promise<RelayLogEvent> {
    return new Promise((resolve) => this.#waiters.add({ match, resolve }));
  }
}

export interface TestRelay {
  readonly relay: Relay;
  readonly port: number;
  readonly log: EventLog;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
}

export const startTestRelay = async (
  limits: Partial<RelayLimits> = {},
  options: {
    readonly databaseFile?: string;
    readonly mux?: boolean;
    readonly proxyProtocol?: boolean;
    readonly quicTransport?: QuicTransport;
  } = {},
): Promise<TestRelay> => {
  const log = new EventLog();
  const relay = await startRelay({
    listen: { host: "127.0.0.1", port: 0, proxyProtocol: options.proxyProtocol ?? false },
    mux: options.mux ?? true,
    relayName: TEST_IDENTITIES.relay.name,
    tls: {
      key: Buffer.from(TEST_IDENTITIES.relay.key),
      cert: Buffer.from(TEST_IDENTITIES.relay.cert),
    },
    hosts: [
      { name: TEST_IDENTITIES.mini.name, secretSha256: sha256(SECRETS.mini) },
      { name: TEST_IDENTITIES.mbp.name, secretSha256: sha256(SECRETS.mbp) },
    ],
    hooks: { databaseFile: options.databaseFile ?? ":memory:" },
    ...(options.quicTransport === undefined ? {} : { quicTransport: options.quicTransport }),
    limits,
    log: log.push,
  });
  return { relay, port: relay.port, log, [Symbol.asyncDispose]: relay.close };
};

export const agentTlsOptions = (port: number) => ({
  host: "127.0.0.1",
  port,
  servername: TEST_IDENTITIES.relay.name,
  ca: TEST_IDENTITIES.relay.cert,
});

/** Sends one agent upgrade request and reports the relay's answer. */
export const agentUpgrade = (
  port: number,
  path: string,
  authorization: string | undefined,
  upgrade = VPS_RELAY_STREAM_PROTOCOL,
) =>
  new Promise<
    | {
        readonly status: 101;
        readonly socket: NodeStream.Duplex;
        readonly head: Buffer;
        readonly headers: NodeHttp.IncomingHttpHeaders;
      }
    | { readonly status: number }
  >((resolve, reject) => {
    const request = NodeHttps.request({
      ...agentTlsOptions(port),
      path,
      agent: false,
      headers: {
        connection: "Upgrade",
        upgrade,
        ...(authorization === undefined ? {} : { authorization }),
      },
    });
    request.once("upgrade", (response, socket, head) =>
      resolve({ status: 101, socket, head, headers: response.headers }),
    );
    request.once("response", (response) => {
      response.resume();
      resolve({ status: response.statusCode ?? 0 });
    });
    request.once("error", reject);
    request.end();
  });

export const relayAuthorization = (secret: string) => `${VPS_RELAY_AUTH_SCHEME} ${secret}`;

/**
 * A stand-in Snow Code host: dials out to the relay, keeps a pool of streams, and terminates TLS
 * in-process with its own key. Its WebSocket echo prefixes text with its name.
 */
export class FakeHost {
  readonly assignments: Array<VpsRelayStreamAssignment> = [];
  readonly demands: Array<number> = [];
  /** Emits `hooks-pending` with the count the relay announced on the control socket. */
  readonly notices = new NodeEvents.EventEmitter();
  control: WebSocket | null = null;
  /** Off models a host that lost power: the relay hears nothing back. */
  answerPings = true;
  readonly #port: number;
  readonly #secret: string;
  readonly #context: NodeTls.SecureContext;
  readonly #http = NodeHttp.createServer();
  readonly #echo = new WebSocketServer({ noServer: true });
  readonly #streams = new Set<NodeStream.Duplex>();
  readonly #options: {
    readonly answerDemand: boolean;
    readonly refill: boolean;
  };

  constructor(
    identity: Identity,
    port: number,
    secret: string,
    options: {
      readonly answerDemand?: boolean;
      readonly refill?: boolean;
    } = {},
  ) {
    this.#port = port;
    this.#secret = secret;
    this.#options = {
      answerDemand: options.answerDemand ?? true,
      refill: options.refill ?? true,
    };
    this.#context = NodeTls.createSecureContext({
      key: identity.key,
      cert: identity.cert,
      minVersion: "TLSv1.3",
    });
    this.#http.on("upgrade", (request, socket, head) =>
      this.#echo.handleUpgrade(request, socket, head, (ws) => {
        ws.on("message", (data, isBinary) =>
          ws.send(isBinary ? data : `${identity.name}:${String(data)}`, { binary: isBinary }),
        );
      }),
    );
  }

  /** Opens the control socket; resolves once the relay accepted it. */
  async connect(): Promise<void> {
    const control = new WebSocket(`wss://127.0.0.1:${this.#port}${VPS_RELAY_CONTROL_PATH}`, {
      ...agentTlsOptions(this.#port),
      headers: { authorization: relayAuthorization(this.#secret) },
      autoPong: false,
    });
    this.control = control;
    control.on("error", ignore);
    control.on("ping", (data) => {
      if (this.answerPings) control.pong(data);
    });
    control.on("message", (data) => {
      const message = decodeControl(String(data));
      if (message.type === "hooks-pending") {
        this.notices.emit("hooks-pending", message.count);
        return;
      }
      this.demands.push(message.count);
      if (!this.#options.answerDemand) return;
      for (let index = 0; index < message.count; index++) this.openStream().catch(ignore);
    });
    await NodeEvents.EventEmitter.once(control, "open");
  }

  /** Opens one pooled stream; resolves once the relay answered 101. */
  async openStream(): Promise<void> {
    const answer = await agentUpgrade(
      this.#port,
      VPS_RELAY_STREAM_PATH,
      relayAuthorization(this.#secret),
    );
    if (answer.status !== 101 || !("socket" in answer)) {
      throw new Error(`stream refused with ${answer.status}`);
    }
    const { socket } = answer;
    this.#streams.add(socket);
    socket.on("error", ignore);
    socket.once("close", () => this.#streams.delete(socket));
    let pending = answer.head;
    let assigned = false;
    const onData = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const newline = pending.indexOf(10);
      if (newline < 0) return;
      assigned = true;
      socket.off("data", onData);
      socket.pause();
      this.assignments.push(decodeAssignment(pending.subarray(0, newline).toString("utf8")));
      socket.unshift(pending.subarray(newline + 1));
      this.serve(socket);
      if (this.#options.refill) this.openStream().catch(ignore);
    };
    // The assignment can arrive in the same read as the 101 answer.
    onData(Buffer.alloc(0));
    if (!assigned) socket.on("data", onData);
  }

  /** Terminates TLS over any byte stream: a relay stream or a direct loopback socket. */
  serve(raw: NodeStream.Duplex) {
    const tls = new NodeTls.TLSSocket(raw, {
      isServer: true,
      secureContext: this.#context,
      ALPNProtocols: ["http/1.1"],
    });
    tls.on("error", ignore);
    this.#http.emit("connection", tls);
  }

  close() {
    this.control?.terminate();
    for (const socket of this.#streams) socket.destroy();
    for (const client of this.#echo.clients) client.terminate();
  }

  [Symbol.dispose]() {
    this.close();
  }
}

/** Connects by SNI and accepts the peer only when its key matches the pin learned at pairing. */
export const connectPinned = async (port: number, serverName: string, pin: string) => {
  const socket = NodeTls.connect({
    host: "127.0.0.1",
    port,
    servername: serverName,
    rejectUnauthorized: false,
    minVersion: "TLSv1.3",
    ALPNProtocols: ["http/1.1"],
  });
  socket.on("error", ignore);
  await NodeEvents.EventEmitter.once(socket, "secureConnect");
  const seen = pinOfCertificate(socket.getPeerCertificate().raw);
  if (seen !== pin) {
    socket.destroy();
    throw new Error(`pin mismatch for ${serverName}`);
  }
  return socket;
};

export interface RelayHttpAnswer {
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

/** An HTTPS request to the relay name, the way a webhook sender or a host reaches the relay. */
export const relayRequest = (
  port: number,
  options: {
    readonly method: string;
    readonly path: string;
    readonly authorization?: string;
    readonly headers?: Record<string, string>;
    readonly body?: Buffer;
    /** Sends the body in chunks with no Content-Length, so only the streamed cap applies. */
    readonly chunked?: boolean;
  },
) =>
  new Promise<RelayHttpAnswer>((resolve, reject) => {
    const request = NodeHttps.request(
      {
        ...agentTlsOptions(port),
        method: options.method,
        path: options.path,
        agent: false,
        headers: {
          ...options.headers,
          ...(options.authorization === undefined ? {} : { authorization: options.authorization }),
          ...(options.chunked ? { "transfer-encoding": "chunked" } : {}),
        },
      },
      (response) => {
        const chunks: Array<Buffer> = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.once("error", reject);
    if (options.chunked && options.body) {
      for (let offset = 0; offset < options.body.length; offset += 65_536) {
        request.write(options.body.subarray(offset, offset + 65_536));
      }
      request.end();
    } else {
      request.end(options.body);
    }
  });

export const openEcho = async (socket: NodeTls.TLSSocket, serverName: string) => {
  const ws = new WebSocket(`wss://${serverName}/`, { createConnection: () => socket });
  ws.on("error", ignore);
  await NodeEvents.EventEmitter.once(ws, "open");
  return ws;
};

export const echo = async (ws: WebSocket, data: string | Buffer): Promise<string | Buffer> => {
  const reply = NodeEvents.EventEmitter.once(ws, "message");
  ws.send(data, { binary: typeof data !== "string" });
  const [message, isBinary] = (await reply) as [Buffer, boolean];
  return isBinary ? message : String(message);
};

/** Opens a client socket and reports whether it closed without receiving a byte. */
export const connectRaw = async (port: number, firstBytes: Buffer) => {
  const socket = NodeNet.connect(port, "127.0.0.1");
  socket.on("error", ignore);
  let received = 0;
  socket.on("data", (chunk: Buffer) => {
    received += chunk.length;
  });
  await NodeEvents.EventEmitter.once(socket, "connect");
  socket.write(firstBytes);
  await NodeEvents.EventEmitter.once(socket, "close");
  return { received };
};

/** A real Node ClientHello record, as a client would send it. */
export const captureClientHello = (servername?: string) =>
  new Promise<Buffer>((resolve) => {
    const [clientEnd, wireEnd] = NodeStream.duplexPair();
    const client = NodeTls.connect({
      socket: clientEnd,
      rejectUnauthorized: false,
      ...(servername === undefined ? {} : { servername }),
    });
    client.on("error", ignore);
    let bytes = Buffer.alloc(0);
    wireEnd.on("data", (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < 5 || bytes.length < 5 + bytes.readUInt16BE(3)) return;
      client.destroy();
      resolve(bytes);
    });
  });

/** Re-frames one ClientHello record into handshake records of at most `fragment` bytes each. */
export const refragment = (record: Buffer, fragment: number): Array<Buffer> => {
  const body = record.subarray(5, 5 + record.readUInt16BE(3));
  const records: Array<Buffer> = [];
  for (let offset = 0; offset < body.length; offset += fragment) {
    const piece = body.subarray(offset, offset + fragment);
    const header = Buffer.from([22, record[1]!, record[2]!, 0, 0]);
    header.writeUInt16BE(piece.length, 3);
    records.push(Buffer.concat([header, piece]));
  }
  return records;
};

/** Splits bytes into `count` pieces of near-equal size. */
export const splitInto = (bytes: Buffer, count: number): Array<Buffer> => {
  const size = Math.ceil(bytes.length / count);
  const pieces: Array<Buffer> = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    pieces.push(bytes.subarray(offset, offset + size));
  }
  return pieces;
};
