// @effect-diagnostics nodeBuiltinImport:off - runs the sidecar bridge against a stand-in executable on real sockets.
import * as NodeFS from "node:fs";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

import { it } from "@effect/vitest";
import type { VpsRelaySettings } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { expect, vi } from "vite-plus/test";

import { NETWORK_CHANGED_COMMAND, createRelayQuic, hostStdinConfig } from "./relayQuic.ts";
import { relayRouteOf } from "./relayRoute.ts";

const listen = vi.hoisted(() => ({ fails: false }));
// A listen that fails (a full disk, a removed temp directory) arrives as an 'error' event.
vi.mock(import("node:net"), async (original) => {
  const actual = await original();
  const createServer = (...args: Array<never>) => {
    const server = (actual.createServer as (...rest: Array<never>) => NodeNet.Server)(...args);
    if (listen.fails) {
      server.listen = (() => {
        queueMicrotask(() => server.emit("error", new Error("listen EACCES")));
        return server;
      }) as typeof server.listen;
    }
    return server;
  };
  return { ...actual, createServer } as typeof actual;
});

const relay: VpsRelaySettings = {
  enabled: true,
  endpoint: "https://relay.example.com:28443/",
  hostName: "mini.example.com",
  secret: "relay-quic-test-secret",
  lanDirect: false,
};

/**
 * A stand-in for `snw-relay-quic`. It records the JSON configuration it was given, reports a
 * connected relay, and then plays the relay: it opens one stream on the host's unix socket for
 * every `assign <json>` line it reads from a file the test appends to. It reports each later stdin
 * line (a command) on stderr.
 */
const writeFakeSidecar = (directory: string) => {
  const script = NodePath.join(directory, "fake-sidecar.mjs");
  NodeFS.writeFileSync(
    script,
    `#!${process.execPath}
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as readline from "node:readline";
const here = path.dirname(new URL(import.meta.url).pathname);
const streamsFile = path.join(here, "streams");
const lines = readline.createInterface({ input: process.stdin });
let started = false;
lines.on("line", (line) => {
  if (started) return process.stderr.write("command " + line);
  started = true;
  const config = JSON.parse(line);
  fs.appendFileSync(path.join(here, "spawns"), "x\\n");
  fs.writeFileSync(path.join(here, "config.json"), line);
  console.log(JSON.stringify({ ev: "dial-failed", reason: "unreachable: first try", retryInMs: 5 }));
  console.log(JSON.stringify({ ev: "connected", rttMs: 7, congestion: "cubic" }));
  // One stream at a time, so a stream the host refuses is settled before the next arrives.
  const queue = [];
  let busy = false;
  const next = () => {
    if (busy) return;
    const stream = queue.shift();
    if (stream === undefined) return;
    busy = true;
    const socket = net.connect(config.socket, () => socket.write(stream + "\\n" + "client-bytes"));
    socket.on("error", () => {});
    socket.on("close", () => { busy = false; next(); });
  };
  const watch = setInterval(() => {
    let text = "";
    try { text = fs.readFileSync(streamsFile, "utf8"); } catch {}
    fs.writeFileSync(streamsFile, "");
    queue.push(...text.split("\\n").filter(Boolean));
    next();
  }, 20);
  lines.on("close", () => {
    clearInterval(watch);
    console.log(JSON.stringify({ ev: "disconnected", reason: "stdin closed" }));
    process.exit(0);
  });
});
`,
  );
  NodeFS.chmodSync(script, 0o755);
  return script;
};

const secureContext = NodeTls.createSecureContext({});

it.live("runs the sidecar with the relay's address and secret, and tracks its connection", () =>
  Effect.gen(function* () {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-quic-test-"));
    const configFile = NodePath.join(directory, "config.json");
    const streamsFile = NodePath.join(directory, "streams");
    const changes: Array<boolean> = [];
    const active = yield* Deferred.make<void>();
    const clients: Array<NodeTls.TLSSocket> = [];
    const arrivals = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    const warnings: Array<string> = [];

    const quic = createRelayQuic({
      binary: writeFakeSidecar(directory),
      relay,
      secureContext,
      ca: "-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----\n",
      onClient: (socket) => {
        socket.on("error", () => {});
        clients.push(socket);
        const arrival = arrivals[clients.length - 1];
        if (arrival !== undefined) Deferred.doneUnsafe(arrival, Effect.void);
      },
      onActiveChange: (next) => {
        changes.push(next);
        if (next) Deferred.doneUnsafe(active, Effect.void);
      },
      log: () => {},
      warn: (message, fields) => warnings.push(`${message} ${JSON.stringify(fields)}`),
    });
    quic.offer(true);
    quic.offer(true);

    yield* Deferred.await(active).pipe(Effect.timeout("10 seconds"));
    const config = JSON.parse(NodeFS.readFileSync(configFile, "utf8")) as {
      readonly caFiles: ReadonlyArray<string>;
      readonly socket: string;
    };
    expect(config).toMatchObject({
      role: "host",
      relay: "relay.example.com:28443",
      serverName: "relay.example.com",
      secret: relay.secret,
    });
    expect(NodeFS.readFileSync(config.caFiles[0]!, "utf8")).toContain("BEGIN CERTIFICATE");
    expect(NodeFS.statSync(config.socket).isSocket()).toBe(true);

    // A stream for this host reaches onClient as a relay-tagged TLS socket.
    NodeFS.writeFileSync(
      streamsFile,
      `${JSON.stringify({ streamId: "s1", serverName: relay.hostName, clientAddress: "8.8.8.8" })}\n`,
    );
    yield* Deferred.await(arrivals[0]!).pipe(Effect.timeout("10 seconds"));
    expect(clients).toHaveLength(1);
    expect(relayRouteOf(clients[0])).toMatchObject({ kind: "relay", clientAddress: "8.8.8.8" });

    // A stream for another name never reaches the app. The stand-in sends the next stream only
    // after the app closed this one, so the second arrival proves the first was refused.
    NodeFS.writeFileSync(
      streamsFile,
      [
        { streamId: "s2", serverName: "other.example.com", clientAddress: null },
        { streamId: "s3", serverName: relay.hostName, clientAddress: "9.9.9.9" },
      ]
        .map((assignment) => `${JSON.stringify(assignment)}\n`)
        .join(""),
    );
    yield* Deferred.await(arrivals[1]!).pipe(Effect.timeout("10 seconds"));
    expect(clients).toHaveLength(2);
    expect(relayRouteOf(clients[1])).toMatchObject({ clientAddress: "9.9.9.9" });

    // A dial that fails is invisible to users, so it must reach the operator's log at warn level.
    expect(warnings.join("\n")).toContain("The VPS relay QUIC connection is down");
    expect(warnings.join("\n")).toContain("unreachable: first try");

    // A second offer on a live bridge starts no second sidecar.
    expect(NodeFS.readFileSync(NodePath.join(directory, "spawns"), "utf8")).toBe("x\n");

    quic.close();
    // Closing is silent: a stale report must not overwrite the next settings generation.
    expect(changes).toEqual([true]);
    yield* Effect.sync(() => {
      expect(NodeFS.existsSync(config.socket)).toBe(false);
      NodeFS.rmSync(directory, { recursive: true, force: true });
      for (const client of clients) client.destroy();
    });
  }),
);

it.live("starts nothing until the relay offers QUIC, and again when it offers it anew", () =>
  Effect.gen(function* () {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-quic-test-"));
    const spawns = NodePath.join(directory, "spawns");
    const changes: Array<boolean> = [];
    const active = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    const quic = createRelayQuic({
      binary: writeFakeSidecar(directory),
      relay,
      secureContext,
      onClient: (socket) => socket.destroy(),
      onActiveChange: (next) => {
        changes.push(next);
        if (next) Deferred.doneUnsafe(active[changes.filter(Boolean).length - 1]!, Effect.void);
      },
      log: () => {},
      warn: () => {},
    });

    // A relay without QUIC says no on every link. The spawn count at the end proves nothing ran.
    quic.offer(false);

    quic.offer(true);
    yield* Deferred.await(active[0]!).pipe(Effect.timeout("10 seconds"));

    // The relay's operator switched QUIC off: the host stops dialing and shows TCP.
    quic.offer(false);
    expect(changes).toEqual([true, false]);

    quic.offer(true);
    yield* Deferred.await(active[1]!).pipe(Effect.timeout("10 seconds"));
    expect(NodeFS.readFileSync(spawns, "utf8")).toBe("x\nx\n");
    quic.close();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }),
);

it.live("keeps the bridge quiet when the binary cannot start", () =>
  Effect.gen(function* () {
    const changes: Array<boolean> = [];
    const stopped = yield* Deferred.make<void>();
    const quic = createRelayQuic({
      binary: "/nonexistent/snw-relay-quic",
      relay,
      secureContext,
      onClient: (socket) => socket.destroy(),
      onActiveChange: (next) => changes.push(next),
      log: () => {},
      warn: (message) => {
        if (message === "The QUIC sidecar stopped") Deferred.doneUnsafe(stopped, Effect.void);
      },
    });
    quic.offer(true);
    yield* Deferred.await(stopped).pipe(Effect.timeout("10 seconds"));
    quic.close();
    expect(changes).toEqual([]);
  }),
);

it.live("logs a socket it cannot listen on instead of crashing the server", () =>
  Effect.gen(function* () {
    listen.fails = true;
    const failed = yield* Deferred.make<void>();
    const quic = createRelayQuic({
      binary: "/nonexistent/snw-relay-quic",
      relay,
      secureContext,
      onClient: (socket) => socket.destroy(),
      onActiveChange: () => {},
      log: () => {},
      warn: (message) => {
        if (message.startsWith("The QUIC bridge could not listen")) {
          Deferred.doneUnsafe(failed, Effect.void);
        }
      },
    });
    quic.offer(true);
    yield* Deferred.await(failed).pipe(Effect.timeout("10 seconds"));
    quic.close();
    yield* Effect.sync(() => {
      listen.fails = false;
    });
  }),
);

it("sends the configuration shape the Rust side reads", () => {
  const fixture: unknown = JSON.parse(
    NodeFS.readFileSync(
      new URL("../../../../native/relay-quic/tests/fixtures/host-config.json", import.meta.url),
      "utf8",
    ),
  );
  expect(
    hostStdinConfig(
      {
        relay: {
          enabled: true,
          endpoint: "https://relay.example.com/",
          hostName: "mini.example.com",
          secret: "s3cret",
          lanDirect: false,
        },
      },
      "/run/host.sock",
      "/run/relay-ca.pem",
    ),
  ).toEqual(fixture);
});

it.live("tells a running sidecar about a network change on its stdin", () =>
  Effect.gen(function* () {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-quic-test-"));
    const command = yield* Deferred.make<string>();
    const listeners = new Set<() => void>();
    const active = yield* Deferred.make<void>();
    const quic = createRelayQuic({
      binary: writeFakeSidecar(directory),
      relay,
      secureContext,
      onClient: (socket) => socket.destroy(),
      onActiveChange: (next) => {
        if (next) Deferred.doneUnsafe(active, Effect.void);
      },
      log: () => {},
      warn: (_message, fields) => {
        const text = String(fields?.["text"] ?? "");
        if (text.startsWith("command ")) Deferred.doneUnsafe(command, Effect.succeed(text));
      },
      networkChanges: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
    );
    quic.offer(true);
    yield* Deferred.await(active).pipe(Effect.timeout("10 seconds"));

    for (const listener of listeners) listener();
    const received = yield* Deferred.await(command).pipe(Effect.timeout("10 seconds"));
    expect(`${received}\n`).toBe(`command ${NETWORK_CHANGED_COMMAND}`);

    quic.close();
    expect(listeners.size).toBe(0);
  }).pipe(Effect.scoped),
);
