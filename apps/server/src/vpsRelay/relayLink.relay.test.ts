// @effect-diagnostics nodeBuiltinImport:off -- drives the real host link against the real relay over loopback sockets.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import { VpsRelayMuxFrame, type VpsRelayProblem, type VpsRelaySettings } from "@t3tools/contracts";
import { encodeFrame, FrameDecoder } from "@t3tools/shared/relayMuxFrames";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { sha256 } from "../../../../infra/vps-relay/src/config.ts";
import {
  startRelay,
  type RelayLimits,
  type RelayLogEvent,
} from "../../../../infra/vps-relay/src/relay.ts";
import type { QuicTransport } from "../../../../infra/vps-relay/src/quicSidecar.ts";
import { Watch } from "../../../../infra/vps-relay/test/harness.ts";
import { connectRelayLink } from "./relayLink.ts";
import { NETWORK_PROBE_MS } from "./relayLinkSupport.ts";
import { issueSelfSignedCertificate } from "./selfSignedCertificate.ts";

const SECRET = "relay-e2e-secret-0123456789abcdefghijklmnop";
const HOST_NAME = "mini.localhost";
const CERTIFICATE_DATES = { notBefore: 1_767_225_600_000, notAfter: 2_082_758_400_000 };

const issue = (hostName: string) => {
  const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: issueSelfSignedCertificate({ privateKey, hostName, ...CERTIFICATE_DATES }),
  };
};
const relayIdentity = issue("localhost");
const hostIdentity = issue(HOST_NAME);
const secureContext = NodeTls.createSecureContext({
  key: hostIdentity.key,
  cert: hostIdentity.cert,
  minVersion: "TLSv1.3",
});

const quicTransport: QuicTransport = {
  isUp: () => false,
  open: async () => undefined,
  close: async () => {},
};

const startTestRelay = (
  options: { mux?: boolean; limits?: Partial<RelayLimits>; quic?: boolean } = {},
) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const events: Array<RelayLogEvent> = [];
      const relay = await startRelay({
        listen: { host: "127.0.0.1", port: 0 },
        mux: options.mux ?? true,
        relayName: "localhost",
        tls: { key: Buffer.from(relayIdentity.key), cert: Buffer.from(relayIdentity.cert) },
        hooks: { databaseFile: ":memory:" },
        hosts: [{ name: HOST_NAME, secretSha256: sha256(SECRET) }],
        limits: options.limits ?? {},
        ...(options.quic ? { quicTransport } : {}),
        log: (event) => events.push(event),
      });
      return { relay, events };
    }),
    ({ relay }) => Effect.promise(() => relay.close()),
  );

/** Forwards TCP both ways and lets a test cut the connections it carries. */
const cuttableProxy = (targetPort: number) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const connections = new Set<NodeNet.Socket>();
      let frozen = false;
      const server = NodeNet.createServer((client) => {
        const upstream = NodeNet.connect(targetPort, "127.0.0.1");
        for (const socket of [client, upstream]) {
          connections.add(socket);
          socket.on("error", () => {});
          socket.on("close", () => {
            connections.delete(socket);
            (socket === client ? upstream : client).destroy();
          });
          const peer = socket === client ? upstream : client;
          socket.on("data", (chunk: Buffer) => {
            if (!frozen) peer.write(chunk);
          });
        }
      });
      server.listen(0, "127.0.0.1");
      await NodeEvents.EventEmitter.once(server, "listening");
      return {
        server,
        port: (server.address() as NodeNet.AddressInfo).port,
        /** Cuts the first accepted connection, which is the oldest link. */
        cutOne: () => {
          const [first] = connections;
          first?.destroy();
        },
        cutAll: () => {
          for (const socket of connections) socket.destroy();
        },
        /** Drops every byte from now on and keeps the sockets open, like a path that died silently. */
        freeze: () => {
          frozen = true;
        },
      };
    }),
    (proxy) =>
      Effect.sync(() => {
        proxy.cutAll();
        proxy.server.close();
      }),
  );

/** A relay that sends its first PING in the same TLS record as the 101, and records what the host sends back. */
const eagerRelay = Effect.acquireRelease(
  Effect.promise(async () => {
    const frameTypes: Array<number> = [];
    const sockets = new Set<NodeTls.TLSSocket>();
    const changes = new Watch();
    const server = NodeTls.createServer(
      { key: relayIdentity.key, cert: relayIdentity.cert, minVersion: "TLSv1.3" },
      (socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
        const decoder = new FrameDecoder();
        let request = "";
        let upgraded = false;
        socket.on("data", (chunk: Buffer) => {
          if (upgraded) {
            decoder.push(chunk, (frame) => frameTypes.push(frame.type));
            changes.notify();
            return;
          }
          request += chunk.toString("latin1");
          if (!request.includes("\r\n\r\n")) return;
          upgraded = true;
          socket.write(
            Buffer.concat([
              Buffer.from(
                "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: snow-relay-mux/1\r\n\r\n",
              ),
              encodeFrame(VpsRelayMuxFrame.Ping, 0, Buffer.alloc(8)),
            ]),
          );
        });
      },
    );
    server.listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(server, "listening");
    return {
      server,
      sockets,
      frameTypes,
      changes,
      port: (server.address() as NodeNet.AddressInfo).port,
    };
  }),
  ({ server, sockets }) =>
    Effect.sync(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    }),
);

interface Observed {
  readonly pools: Array<{ open: number; problem: VpsRelayProblem | undefined; transport: string }>;
  readonly clients: Array<NodeStream.Duplex>;
  /** Every QUIC offer decision the link reported, in order. */
  readonly offers: Array<boolean>;
  readonly changes: Watch;
}

const makeObserved = (): Observed => ({ pools: [], clients: [], offers: [], changes: new Watch() });

const until = (observed: Observed, check: () => boolean) =>
  Effect.promise(() => observed.changes.when(check));

const hostServer = Effect.acquireRelease(
  Effect.sync(() => NodeHttp.createServer((_request, response) => response.end("hello from mini"))),
  (server) => Effect.sync(() => server.closeAllConnections()),
);

const settingsFor = (port: number, secret = SECRET): VpsRelaySettings => ({
  enabled: true,
  endpoint: `https://localhost:${port}`,
  hostName: HOST_NAME,
  secret,
  lanDirect: false,
});

/** The host link's inputs, with every observation recorded in `observed`. */
const linkInput = (port: number, observed: Observed, server: NodeHttp.Server) => ({
  relay: settingsFor(port),
  secureContext,
  ca: relayIdentity.cert,
  onPoolChange: (open: number, problem: VpsRelayProblem | undefined, transport: "mux" | "pool") => {
    observed.pools.push({ open, problem, transport });
    observed.changes.notify();
  },
  onClient: (socket: NodeStream.Duplex) => {
    observed.clients.push(socket);
    socket.on("error", () => {});
    server.emit("connection", socket);
    observed.changes.notify();
  },
  onQuicOffer: (offered: boolean) => {
    observed.offers.push(offered);
    observed.changes.notify();
  },
  onHooksPending: () => {},
});

/** Runs the host link against `port`, and answers each relay client with a small HTTP server. */
const startHost = (port: number) =>
  Effect.gen(function* () {
    const server = yield* hostServer;
    const observed = makeObserved();
    const fiber = yield* connectRelayLink(linkInput(port, observed, server)).pipe(
      Effect.forkScoped,
    );
    return { observed, fiber };
  });

const fetchThrough = (relayPort: number) =>
  new Promise<string>((resolve, reject) => {
    const socket = NodeTls.connect({
      host: "127.0.0.1",
      port: relayPort,
      servername: HOST_NAME,
      rejectUnauthorized: false,
      ALPNProtocols: ["http/1.1"],
    });
    let body = "";
    socket.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    socket.once("secureConnect", () => {
      socket.write(`GET / HTTP/1.1\r\nhost: ${HOST_NAME}\r\nconnection: close\r\n\r\n`);
    });
    socket.once("close", () => resolve(body));
    socket.once("error", reject);
  });

const twoLinksUp = (observed: Observed) =>
  until(observed, () => observed.pools.some((pool) => pool.open === 2));

describe("the QUIC offer the host link reads", () => {
  it.live("is taken from a relay with QUIC on, over mux", () =>
    Effect.gen(function* () {
      const { relay } = yield* startTestRelay({ quic: true });
      const { observed } = yield* startHost(relay.port);
      yield* twoLinksUp(observed);
      expect(observed.offers.length).toBeGreaterThan(0);
      expect(new Set(observed.offers)).toEqual(new Set([true]));
    }),
  );

  it.live("is taken from a relay with QUIC on, over the legacy pool", () =>
    Effect.gen(function* () {
      const { relay } = yield* startTestRelay({ quic: true, mux: false });
      const { observed } = yield* startHost(relay.port);
      yield* until(observed, () => observed.pools.some((pool) => pool.transport === "pool"));
      yield* until(observed, () => observed.offers.length > 0);
      expect(new Set(observed.offers)).toEqual(new Set([true]));
    }),
  );

  it.live("is declined by a relay without QUIC, and the link still serves clients", () =>
    Effect.gen(function* () {
      const { relay } = yield* startTestRelay();
      const { observed } = yield* startHost(relay.port);
      yield* twoLinksUp(observed);
      expect(observed.offers.length).toBeGreaterThan(0);
      expect(new Set(observed.offers)).toEqual(new Set([false]));
      const reply = yield* Effect.promise(() => fetchThrough(relay.port));
      expect(reply).toContain("hello from mini");
    }),
  );

  it.live("is declined by a relay from before the offer existed", () =>
    Effect.gen(function* () {
      const relay = yield* eagerRelay;
      const { observed } = yield* startHost(relay.port);
      yield* until(observed, () => observed.pools.some((pool) => pool.open === 1));
      expect(new Set(observed.offers)).toEqual(new Set([false]));
    }),
  );
});

describe("the host link against the real relay", () => {
  it.live("serves clients over mux, with two links and no demand round trip", () =>
    Effect.gen(function* () {
      const { relay, events } = yield* startTestRelay();
      const { observed } = yield* startHost(relay.port);
      yield* twoLinksUp(observed);
      expect(new Set(observed.pools.map((pool) => pool.transport))).toEqual(new Set(["mux"]));

      const replies = yield* Effect.promise(() =>
        Promise.all(Array.from({ length: 40 }, () => fetchThrough(relay.port))),
      );
      expect(replies.every((reply) => reply.includes("hello from mini"))).toBe(true);
      expect(events.some((event) => event.ev === "demand")).toBe(false);
      expect(events.filter((event) => event.result === "spliced")).toHaveLength(40);
      expect(observed.clients).toHaveLength(40);
    }),
  );

  it.live("resumes the inner TLS 1.3 session through the relay and keeps ALPN at http/1.1", () =>
    Effect.gen(function* () {
      const { relay } = yield* startTestRelay();
      const { observed } = yield* startHost(relay.port);
      yield* twoLinksUp(observed);

      const handshake = async (session?: Buffer) => {
        const socket = NodeTls.connect({
          host: "127.0.0.1",
          port: relay.port,
          servername: HOST_NAME,
          rejectUnauthorized: false,
          ALPNProtocols: ["h2", "http/1.1"],
          ...(session ? { session } : {}),
        });
        // A resumed handshake may not earn another ticket, so only the first one waits for it.
        const ticket = session
          ? Promise.resolve(session)
          : (NodeEvents.EventEmitter.once(socket, "session") as Promise<[Buffer]>).then(
              ([next]) => next,
            );
        socket.resume();
        await NodeEvents.EventEmitter.once(socket, "secureConnect");
        const outcome = {
          resumed: socket.isSessionReused(),
          alpn: socket.alpnProtocol,
          session: await ticket,
        };
        socket.destroy();
        return outcome;
      };

      const first = yield* Effect.promise(() => handshake());
      const second = yield* Effect.promise(() => handshake(first.session));
      expect([first.resumed, second.resumed]).toEqual([false, true]);
      expect([first.alpn, second.alpn]).toEqual(["http/1.1", "http/1.1"]);
    }),
  );

  it.live("falls back to the pooled transport when the relay predates mux", () =>
    Effect.gen(function* () {
      const { relay, events } = yield* startTestRelay({ mux: false });
      const { observed } = yield* startHost(relay.port);
      yield* until(observed, () => observed.pools.some((pool) => pool.open === 6));
      expect(observed.pools.at(-1)).toMatchObject({ transport: "pool", open: 6 });
      expect(events.find((event) => event.ev === "host-up")).toMatchObject({ transport: "pool" });

      expect(yield* Effect.promise(() => fetchThrough(relay.port))).toContain("hello from mini");
    }),
  );

  it.live("redials a lost link on its own and keeps serving meanwhile", () =>
    Effect.gen(function* () {
      const { relay } = yield* startTestRelay();
      const proxy = yield* cuttableProxy(relay.port);
      const { observed, fiber } = yield* startHost(proxy.port);
      yield* twoLinksUp(observed);

      proxy.cutOne();
      yield* until(observed, () => observed.pools.at(-1)?.open === 1);
      expect(yield* Effect.promise(() => fetchThrough(proxy.port))).toContain("hello from mini");
      yield* until(observed, () => observed.pools.at(-1)?.open === 2);
      expect(fiber.pollUnsafe()).toBeUndefined();
    }),
  );

  it.live("takes the relay's first frame when it arrives with the 101", () =>
    Effect.gen(function* () {
      const relay = yield* eagerRelay;
      const { observed } = yield* startHost(relay.port);
      yield* Effect.promise(() =>
        relay.changes.when(() => relay.frameTypes.includes(VpsRelayMuxFrame.Pong)),
      );
      yield* until(observed, () => observed.pools.some((pool) => pool.open >= 1));
    }),
  );

  it.live("fails with a connected disconnect once every link is gone", () =>
    Effect.gen(function* () {
      const { relay } = yield* startTestRelay();
      const proxy = yield* cuttableProxy(relay.port);
      const server = yield* hostServer;
      const observed = makeObserved();
      const failure = yield* Effect.flip(
        connectRelayLink(linkInput(proxy.port, observed, server)),
      ).pipe(Effect.forkScoped);
      yield* twoLinksUp(observed);

      proxy.cutAll();
      expect(yield* Fiber.join(failure)).toMatchObject({
        _tag: "VpsRelayDisconnectedError",
        connected: true,
      });
    }),
  );

  it.live("after a network change, drops silent links within the probe, not the dead timer", () =>
    Effect.gen(function* () {
      const { relay } = yield* startTestRelay();
      const proxy = yield* cuttableProxy(relay.port);
      const server = yield* hostServer;
      const observed = makeObserved();
      const listeners = new Set<() => void>();
      const networkChanged = () => {
        for (const listener of listeners) listener();
      };
      const failure = yield* Effect.flip(
        connectRelayLink({
          ...linkInput(proxy.port, observed, server),
          networkChanges: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        }),
      ).pipe(Effect.forkScoped);
      yield* twoLinksUp(observed);

      // Silent links would otherwise wait out the mux's 15 s dead timer.
      proxy.freeze();
      networkChanged();
      const error = yield* Fiber.join(failure).pipe(Effect.timeout(NETWORK_PROBE_MS + 3_000));
      expect(error).toMatchObject({ _tag: "VpsRelayDisconnectedError", connected: true });
      expect(listeners.size).toBe(0);
    }),
  );

  it.live("resets a client at once when the relay's link is cut mid-session", () =>
    Effect.gen(function* () {
      const { relay } = yield* startTestRelay();
      const proxy = yield* cuttableProxy(relay.port);
      const { observed } = yield* startHost(proxy.port);
      yield* twoLinksUp(observed);

      const socket = NodeTls.connect({
        host: "127.0.0.1",
        port: relay.port,
        servername: HOST_NAME,
        rejectUnauthorized: false,
      });
      socket.on("error", () => {});
      yield* Effect.promise(() => NodeEvents.EventEmitter.once(socket, "secureConnect"));
      yield* until(observed, () => observed.clients.length === 1);
      const closed = NodeEvents.EventEmitter.once(observed.clients[0]!, "close");
      // Both links carry the stream; cutting every link resets it on the host side.
      proxy.cutAll();
      yield* Effect.promise(() => closed);
      socket.destroy();
    }),
  );

  it.live("reports an unauthorized host as a failed link, not a fallback", () =>
    Effect.gen(function* () {
      const { relay } = yield* startTestRelay();
      const error = yield* Effect.flip(
        connectRelayLink({
          relay: settingsFor(relay.port, "wrong-secret"),
          secureContext,
          ca: relayIdentity.cert,
          onPoolChange: () => {},
          onClient: () => {},
          onHooksPending: () => {},
        }),
      );
      expect(error).toMatchObject({ problem: "unauthorized" });
    }),
  );
});
