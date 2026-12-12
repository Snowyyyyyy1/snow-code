// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- spawns the Rust sidecar and bridges plain sockets to it.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import type { RelayHostEntry } from "./config.ts";

/**
 * A second way to reach a host: one QUIC connection per host, one stream per client. The relay
 * still reads the ClientHello and writes the assignment itself; the transport only carries bytes.
 */
export interface QuicTransport {
  /** True while the host holds an authenticated QUIC connection that is hearing from its peer. */
  readonly isUp: (hostName: string) => boolean;
  /** A stream toward the host, or `undefined` when the relay should use the TCP path instead. */
  readonly open: (hostName: string) => Promise<NodeNet.Socket | undefined>;
  readonly close: () => Promise<void>;
}

/** The sidecar's own endpoint: the UDP port a host dials. */
export interface QuicSidecar extends QuicTransport {
  readonly udpPort: number;
}

export interface QuicSidecarOptions {
  readonly binary: string;
  readonly listen: { readonly host: string; readonly port: number };
  readonly tls: { readonly key: Buffer; readonly cert: Buffer };
  readonly hosts: ReadonlyArray<RelayHostEntry>;
  readonly congestion?: "cubic" | "bbr" | "newreno";
  /** The first wait before restarting a sidecar that exited; doubles up to 30 s. Tests lower it. */
  readonly restartBaseMs?: number;
  readonly log: (event: { readonly ev: string } & Readonly<Record<string, unknown>>) => void;
}

/** The answer to `open <host>` arrives within a round trip on the local socket. */
const OPEN_TIMEOUT_MS = 3_000;
const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 2_000;
const RESTART_BASE_MS = 1_000;
const RESTART_CAP_MS = 30_000;
/** A sidecar that ran this long was healthy, so its next restart starts from the base delay. */
const HEALTHY_MS = 60_000;

const socketAddress = ({ host, port }: { readonly host: string; readonly port: number }) =>
  `${host.includes(":") ? `[${host}]` : host}:${port}`;

/** The one line of JSON the sidecar reads on stdin. `native/relay-quic/tests/fixtures` pins its shape. */
export const relayStdinConfig = (options: QuicSidecarOptions, socketPath: string) => ({
  role: "relay",
  listen: socketAddress(options.listen),
  certPem: options.tls.cert.toString("utf8"),
  keyPem: options.tls.key.toString("utf8"),
  hosts: options.hosts.map((host) => ({
    name: host.name,
    secretSha256: host.secretSha256.toString("hex"),
  })),
  socket: socketPath,
  tuning: options.congestion ? { congestion: options.congestion } : {},
});

/**
 * Starts the sidecar and resolves once its UDP endpoint listens. Rejects if the first start fails.
 * After that, a sidecar that exits is started again with a growing delay, and `isUp` is false
 * until the new process reports its hosts.
 */
export const startQuicSidecar = async (options: QuicSidecarOptions): Promise<QuicSidecar> => {
  const { log } = options;
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snw-quic-"));
  const socketPath = NodePath.join(directory, "relay.sock");
  const restartBaseMs = options.restartBaseMs ?? RESTART_BASE_MS;
  const up = new Set<string>();
  let current: { readonly child: NodeChildProcess.ChildProcess; exited: boolean } | undefined;
  let stopping = false;
  let failures = 0;
  let restart: ReturnType<typeof setTimeout> | undefined;
  let udpPort = 0;
  let allExited = Promise.resolve();
  /** The first start reports its failure to the caller; later ones are retried here. */
  let booted = false;

  /** Runs one sidecar process. Resolves once it listens; rejects if it dies or stalls first. */
  const launch = () =>
    new Promise<void>((resolve, reject) => {
      const startedAt = Date.now();
      const child = NodeChildProcess.spawn(options.binary, [], { stdio: ["pipe", "pipe", "pipe"] });
      const run = { child, exited: false };
      current = run;
      let listening = false;
      const timer = setTimeout(() => {
        reject(new Error("The QUIC sidecar did not start."));
        child.kill();
      }, START_TIMEOUT_MS);
      const exitedAt = new Promise<void>((done) => {
        child.once("exit", (code, signal) => {
          run.exited = true;
          if (current === run) up.clear();
          clearTimeout(timer);
          log({ ev: "quic-exit", code, signal });
          if (!listening) reject(new Error("The QUIC sidecar exited while starting."));
          if (booted) scheduleRestart(listening ? Date.now() - startedAt : 0);
          done();
        });
      });
      allExited = exitedAt;
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.stderr.on("data", (chunk: Buffer) =>
        log({ ev: "quic-stderr", text: chunk.toString("utf8").trim() }),
      );
      NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
        let event: { readonly ev?: string; readonly host?: string; readonly addr?: string };
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event.ev === "listening") {
          udpPort = Number(event.addr?.split(":").pop());
          listening = true;
          clearTimeout(timer);
          resolve();
        }
        if (current !== run) return;
        if (event.ev === "host-up" && event.host) up.add(event.host);
        if (event.ev === "host-down" && event.host) up.delete(event.host);
        log({ ...event, ev: `quic-${event.ev ?? "event"}` });
      });
      child.stdin.on("error", () => {});
      child.stdin.write(`${JSON.stringify(relayStdinConfig(options, socketPath))}\n`);
    });

  function scheduleRestart(lasted: number) {
    if (stopping) return;
    failures = lasted >= HEALTHY_MS ? 1 : failures + 1;
    const delay = Math.min(RESTART_CAP_MS, restartBaseMs * 2 ** (failures - 1));
    log({ ev: "quic-restart", inMs: delay });
    restart = setTimeout(() => {
      launch().catch((error: unknown) => log({ ev: "quic-restart-failed", error: String(error) }));
    }, delay);
  }

  const cleanUp = () => NodeFS.rmSync(directory, { recursive: true, force: true });
  try {
    await launch();
    booted = true;
  } catch (error) {
    stopping = true;
    current?.child.kill();
    cleanUp();
    throw error;
  }

  const open = (hostName: string) =>
    new Promise<NodeNet.Socket | undefined>((resolve) => {
      const socket = NodeNet.connect(socketPath);
      const release = () => {
        clearTimeout(timer);
        socket.off("data", onReply);
        socket.off("error", onFailure);
        socket.off("close", onFailure);
      };
      const onFailure = () => {
        release();
        socket.destroy();
        resolve(undefined);
      };
      const timer = setTimeout(onFailure, OPEN_TIMEOUT_MS);
      const onReply = (chunk: Buffer) => {
        const newline = chunk.indexOf(0x0a);
        if (newline < 0) return;
        socket.pause();
        const rest = chunk.subarray(newline + 1);
        if (rest.length > 0) socket.unshift(rest);
        if (chunk.subarray(0, newline).toString("utf8") !== "ok") return onFailure();
        // From here the socket belongs to the splice, which attaches its own error handling.
        release();
        resolve(socket);
      };
      socket.on("data", onReply);
      socket.once("error", onFailure);
      socket.once("close", onFailure);
      socket.once("connect", () => socket.write(`open ${hostName}\n`));
    });

  return {
    get udpPort() {
      return udpPort;
    },
    isUp: (hostName) => current?.exited === false && up.has(hostName),
    open: (hostName) => (current?.exited === false ? open(hostName) : Promise.resolve(undefined)),
    close: async () => {
      stopping = true;
      clearTimeout(restart);
      const running = current;
      if (running !== undefined && !running.exited) {
        // Closing stdin is the sidecar's cue to shut down; the kill is a backstop.
        running.child.stdin?.end();
        const timer = setTimeout(() => running.child.kill(), STOP_TIMEOUT_MS);
        await allExited;
        clearTimeout(timer);
      }
      cleanUp();
    },
  };
};
