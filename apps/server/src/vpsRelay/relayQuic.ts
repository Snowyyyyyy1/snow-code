// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- the sidecar's pipes, its unix socket, and its restart timer are Node callbacks; the Effect fiber owns them only through cleanup.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import type * as NodeStream from "node:stream";

import type { VpsRelaySettings } from "@t3tools/contracts";
import * as Option from "effect/Option";

import { decodeAssignment, readAssignmentLine } from "./relayLinkSupport.ts";
import { displayClientAddress, tagRelayRoute } from "./relayRoute.ts";

const ASSIGNMENT_TIMEOUT_MS = 10_000;
const RESTART_BASE_MS = 5_000;
const RESTART_CAP_MS = 300_000;
const STOP_TIMEOUT_MS = 2_000;
/** A sidecar that ran this long was healthy, so its next restart starts from the base delay. */
const HEALTHY_MS = 60_000;

export interface RelayQuicInput {
  readonly binary: string;
  readonly relay: VpsRelaySettings;
  /** Trust anchor for the relay's certificate, as PEM. Unset, the sidecar trusts the roots Node bundles. */
  readonly ca?: string;
  /** A client's connection, delivered as raw HTTP over the relay stream. */
  readonly onClient: (socket: NodeStream.Duplex) => void;
  /** True while the relay holds this host's QUIC connection. */
  readonly onActiveChange: (active: boolean) => void;
  readonly log: (message: string, fields?: Readonly<Record<string, unknown>>) => void;
  /** For what an operator must see: a dial that fails stays silent on the TCP link. */
  readonly warn: (message: string, fields?: Readonly<Record<string, unknown>>) => void;
  /** Subscribes to network switches and wakes from sleep; returns the unsubscribe. */
  readonly networkChanges?: (listener: () => void) => () => void;
}

/** The stdin command that makes the sidecar rebind its UDP socket and redial without waiting. */
export const NETWORK_CHANGED_COMMAND = "network-changed\n";

const relayAddress = (endpoint: string) => {
  const url = new URL(endpoint);
  return { address: `${url.hostname}:${url.port === "" ? "443" : url.port}`, name: url.hostname };
};

/** The one line of JSON the sidecar reads on stdin. `native/relay-quic/tests/fixtures` pins its shape. */
export const hostStdinConfig = (
  input: Pick<RelayQuicInput, "relay">,
  socketPath: string,
  caFile: string | undefined,
) => {
  const relay = relayAddress(input.relay.endpoint);
  return {
    role: "host",
    relay: relay.address,
    serverName: relay.name,
    secret: input.relay.secret,
    socket: socketPath,
    ...(caFile === undefined ? {} : { caFiles: [caFile] }),
  };
};

/**
 * Runs the QUIC sidecar for one relay. The sidecar dials the relay's UDP port, which has the same
 * number as its TCP port, and hands each stream the relay opens to a unix socket this function
 * listens on. A stream carries what a pooled TCP stream carries: the assignment line, then the
 * client's TLS session. Returns the close function.
 */
const openRelayQuic = (input: RelayQuicInput): (() => void) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snw-quic-"));
  const socketPath = NodePath.join(directory, "host.sock");
  const caFile = input.ca === undefined ? undefined : NodePath.join(directory, "relay-ca.pem");
  if (caFile !== undefined && input.ca !== undefined) NodeFS.writeFileSync(caFile, input.ca);
  let child: NodeChildProcess.ChildProcess | undefined;
  let restart: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let active = false;
  let closed = false;

  const setActive = (next: boolean) => {
    if (closed || active === next) return;
    active = next;
    input.onActiveChange(next);
  };

  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => {});
    const timer = setTimeout(() => socket.destroy(), ASSIGNMENT_TIMEOUT_MS);
    socket.once("close", () => clearTimeout(timer));
    readAssignmentLine(socket, (line, rest) => {
      clearTimeout(timer);
      const assignment = decodeAssignment(line.toString("utf8"));
      // The relay speaks for the SNI it routed; a stream for another name is not ours.
      if (
        Option.isNone(assignment) ||
        assignment.value.serverName !== input.relay.hostName ||
        assignment.value.mode !== "raw-http"
      ) {
        return socket.destroy();
      }
      if (rest.length > 0) socket.unshift(rest);
      tagRelayRoute(socket, {
        kind: "relay",
        mode: "e2ee-http",
        clientAddress: displayClientAddress(assignment.value.clientAddress),
        keyExchange: undefined,
      });
      input.onClient(socket);
    });
  });

  // Without a listener a failed listen is an uncaught exception that takes the whole server down.
  server.on("error", (error) =>
    input.warn("The QUIC bridge could not listen on its socket", { error: String(error) }),
  );

  const scheduleRestart = (lasted: number) => {
    if (closed) return;
    failures = lasted >= HEALTHY_MS ? 0 : failures + 1;
    const delay = Math.min(RESTART_CAP_MS, RESTART_BASE_MS * 2 ** Math.max(0, failures - 1));
    restart = setTimeout(spawnSidecar, delay);
  };

  function spawnSidecar() {
    if (closed) return;
    const startedAt = Date.now();
    const sidecar = NodeChildProcess.spawn(input.binary, [], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = sidecar;
    sidecar.stdin.on("error", () => {});
    sidecar.stdin.write(`${JSON.stringify(hostStdinConfig(input, socketPath, caFile))}\n`);
    NodeReadline.createInterface({ input: sidecar.stdout }).on("line", (line) => {
      let event: { ev?: string; reason?: string; retryInMs?: number; rttMs?: number };
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.ev === "connected") {
        setActive(true);
        input.log("The VPS relay QUIC connection is up", { rttMs: event.rttMs });
      } else if (event.ev === "disconnected" || event.ev === "dial-failed") {
        setActive(false);
        input.warn("The VPS relay QUIC connection is down", {
          event: event.ev,
          reason: event.reason,
          retryInMs: event.retryInMs,
        });
      }
    });
    sidecar.stderr.on("data", (chunk: Buffer) =>
      input.warn("The QUIC sidecar reported an error", { text: chunk.toString("utf8").trim() }),
    );
    let ended = false;
    const onEnd = (detail: string) => {
      if (ended) return;
      ended = true;
      setActive(false);
      if (!closed) input.warn("The QUIC sidecar stopped", { detail });
      scheduleRestart(Date.now() - startedAt);
    };
    sidecar.once("error", (error) => onEnd(String(error)));
    sidecar.once("exit", (code, signal) => onEnd(`code ${code} signal ${signal}`));
  }

  server.listen(socketPath, spawnSidecar);

  const unsubscribe = input.networkChanges?.(() => {
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      child.stdin?.write(NETWORK_CHANGED_COMMAND);
    }
  });

  return () => {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    clearTimeout(restart);
    const sidecar = child;
    if (sidecar !== undefined && sidecar.exitCode === null) {
      // Closing stdin asks the sidecar to close its connection cleanly; the kill is a backstop.
      sidecar.stdin?.end();
      const backstop = setTimeout(() => sidecar.kill(), STOP_TIMEOUT_MS);
      sidecar.once("exit", () => clearTimeout(backstop));
    }
    server.close();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  };
};

export interface RelayQuic {
  /**
   * Reports what the relay's latest answer said. A relay that offers QUIC gets one sidecar; one
   * that does not gets none, and a sidecar from an earlier offer stops.
   */
  readonly offer: (offered: boolean) => void;
  /** Stops the sidecar without a report: the settings generation that owned it is gone. */
  readonly close: () => void;
}

/** Starts nothing until the relay offers. It never fails: a sidecar that cannot run leaves TCP as is. */
export const createRelayQuic = (input: RelayQuicInput): RelayQuic => {
  let stop: (() => void) | undefined;
  let active = false;
  const track = (next: boolean) => {
    active = next;
    input.onActiveChange(next);
  };
  return {
    offer: (offered) => {
      if (offered) {
        stop ??= openRelayQuic({ ...input, onActiveChange: track });
        return;
      }
      if (stop === undefined) return;
      stop();
      stop = undefined;
      if (active) track(false);
    },
    close: () => {
      stop?.();
      stop = undefined;
    },
  };
};
