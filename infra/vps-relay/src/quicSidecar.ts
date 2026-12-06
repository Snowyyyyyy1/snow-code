// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - spawns the Rust sidecar and bridges plain sockets to it.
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
  readonly log: (event: { readonly ev: string } & Readonly<Record<string, unknown>>) => void;
}

/** The answer to `open <host>` arrives within a round trip on the local socket. */
const OPEN_TIMEOUT_MS = 3_000;
const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 2_000;

const socketAddress = ({ host, port }: { readonly host: string; readonly port: number }) =>
  `${host.includes(":") ? `[${host}]` : host}:${port}`;

/** Starts the sidecar and resolves once its UDP endpoint listens. Rejects if it cannot. */
export const startQuicSidecar = async (options: QuicSidecarOptions): Promise<QuicSidecar> => {
  const { log } = options;
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snw-quic-"));
  const socketPath = NodePath.join(directory, "relay.sock");
  const up = new Set<string>();
  const child = NodeChildProcess.spawn(options.binary, [], { stdio: ["pipe", "pipe", "pipe"] });
  let exited = false;
  let udpPort = 0;

  const stopped = new Promise<void>((resolve) => {
    child.once("exit", (code, signal) => {
      exited = true;
      up.clear();
      log({ ev: "quic-exit", code, signal });
      resolve();
    });
  });
  const cleanUp = () => NodeFS.rmSync(directory, { recursive: true, force: true });
  child.stderr.on("data", (chunk: Buffer) =>
    log({ ev: "quic-stderr", text: chunk.toString("utf8").trim() }),
  );

  const listening = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The QUIC sidecar did not start.")),
      START_TIMEOUT_MS,
    );
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    void stopped.then(() => {
      clearTimeout(timer);
      reject(new Error("The QUIC sidecar exited while starting."));
    });
    NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
      let event: { readonly ev?: string; readonly host?: string; readonly addr?: string };
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.ev === "listening") {
        udpPort = Number(event.addr?.split(":").pop());
        clearTimeout(timer);
        resolve();
      }
      if (event.ev === "host-up" && event.host) up.add(event.host);
      if (event.ev === "host-down" && event.host) up.delete(event.host);
      log({ ...event, ev: `quic-${event.ev ?? "event"}` });
    });
  });

  child.stdin.on("error", () => {});
  child.stdin.write(
    `${JSON.stringify({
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
    })}\n`,
  );
  try {
    await listening;
  } catch (error) {
    child.kill();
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
    udpPort,
    isUp: (hostName) => !exited && up.has(hostName),
    open: (hostName) => (exited ? Promise.resolve(undefined) : open(hostName)),
    close: async () => {
      // Closing stdin is the sidecar's cue to shut down; the kill is a backstop.
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), STOP_TIMEOUT_MS);
      await stopped;
      clearTimeout(timer);
      cleanUp();
    },
  };
};
