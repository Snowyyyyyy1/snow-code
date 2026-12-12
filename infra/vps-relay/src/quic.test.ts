// oxlint-disable effecttsgo/node-builtin-import -- exercises the relay's QUIC path over real sockets.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  VPS_RELAY_CONTROL_PATH,
  VPS_RELAY_MUX_PROTOCOL,
  VPS_RELAY_QUIC_HEADER,
  VPS_RELAY_QUIC_OFFER,
  VPS_RELAY_STREAM_PATH,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import WebSocket from "ws";

import { FakeMuxHost } from "../test/muxHost.ts";
import {
  FakeHost,
  SECRETS,
  agentTlsOptions,
  agentUpgrade,
  captureClientHello,
  connectPinned,
  echo,
  openEcho,
  pinOfCertificate,
  relayAuthorization,
  startTestRelay,
} from "../test/harness.ts";
import { TEST_IDENTITIES } from "../test/certificates.ts";
import { sha256 } from "./config.ts";
import { startQuicSidecar, type QuicTransport } from "./quicSidecar.ts";

const MINI = TEST_IDENTITIES.mini;
const MINI_PIN = pinOfCertificate(MINI.cert);
const ignore = () => {};

/** Takes over uncaught exceptions for one test, so a crash the relay would suffer is an assertion. */
const catchUncaught = () => {
  const previous = process.rawListeners("uncaughtException");
  const errors: Array<Error> = [];
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", (error) => errors.push(error));
  return {
    errors,
    [Symbol.dispose]: () => {
      process.removeAllListeners("uncaughtException");
      for (const listener of previous) {
        process.on("uncaughtException", listener as NodeJS.UncaughtExceptionListener);
      }
    },
  };
};

/** A connected pair of loopback sockets: what the relay holds, and what stands behind the sidecar. */
const socketPair = () =>
  new Promise<[NodeNet.Socket, NodeNet.Socket]>((resolve) => {
    let outgoing!: NodeNet.Socket;
    const server = NodeNet.createServer((accepted) => {
      server.close();
      resolve([outgoing, accepted]);
    });
    server.listen(0, "127.0.0.1", () => {
      // No error listener here: the relay must attach its own, as it does for a real sidecar socket.
      outgoing = NodeNet.connect((server.address() as NodeNet.AddressInfo).port, "127.0.0.1");
    });
  });

/** Reads up to the first newline, hands the rest back to the socket, and pauses it. */
const readLine = (socket: NodeNet.Socket) =>
  new Promise<string>((resolve) => {
    let pending = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const newline = pending.indexOf(10);
      if (newline < 0) return;
      socket.off("data", onData);
      socket.pause();
      socket.unshift(pending.subarray(newline + 1));
      resolve(pending.subarray(0, newline).toString("utf8"));
    };
    socket.on("data", onData);
  });

/**
 * A transport whose far end is a host process on a plain socket pair, with no QUIC between. It
 * isolates what the relay does with a transport from what a transport does with bytes.
 */
const localTransport = (
  host: () => FakeHost,
  behaviour: { up: boolean; refuse: boolean },
): { readonly transport: QuicTransport; readonly opened: Array<NodeNet.Socket> } => {
  const opened: Array<NodeNet.Socket> = [];
  return {
    opened,
    transport: {
      isUp: () => behaviour.up,
      open: async () => {
        if (behaviour.refuse) return undefined;
        const [relayEnd, hostEnd] = await socketPair();
        opened.push(relayEnd);
        // The host process reads the assignment line, then terminates TLS on what follows.
        void readLine(hostEnd).then(() => host().serve(hostEnd));
        return relayEnd;
      },
      close: async () => {},
    },
  };
};

describe("relay routing over a QUIC transport", () => {
  it("splices a client onto a QUIC stream and leaves the TCP pool untouched", async () => {
    let mini: FakeHost | undefined;
    const quic = localTransport(() => mini!, { up: true, refuse: false });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    mini = new FakeHost(MINI, relay.port, SECRETS.mini, { refill: false });
    using _mini = mini;
    await mini.connect();

    const ws = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    expect(await echo(ws, "over quic")).toBe(`${MINI.name}:over quic`);
    expect(relay.log.events.find((event) => event.result === "spliced")).toMatchObject({
      transport: "quic",
      sni: MINI.name,
    });
    expect(quic.opened).toHaveLength(1);
    expect(mini.demands).toEqual([]);
    ws.terminate();
  });

  it("serves the client from the TCP pool when the transport refuses the stream", async () => {
    const quic = localTransport(() => mini, { up: true, refuse: true });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini);
    await mini.connect();
    await mini.openStream();

    const ws = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    expect(await echo(ws, "fallback")).toBe(`${MINI.name}:fallback`);
    expect(relay.log.events.some((event) => event.ev === "quic-fallback")).toBe(true);
    expect(relay.log.events.find((event) => event.result === "spliced")).toMatchObject({
      transport: "pool",
    });
    ws.terminate();
  });

  it("uses the TCP pool without asking QUIC while the host has no QUIC connection", async () => {
    const quic = localTransport(() => mini, { up: false, refuse: false });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini);
    await mini.connect();
    await mini.openStream();

    const ws = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    expect(await echo(ws, "tcp")).toBe(`${MINI.name}:tcp`);
    expect(quic.opened).toHaveLength(0);
    ws.terminate();
  });

  it("survives a tunnel that fails while a client is spliced to it", async () => {
    using uncaught = catchUncaught();
    const quic = localTransport(() => mini, { up: true, refuse: false });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini, { refill: false });

    const first = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    expect(await echo(first, "before")).toBe(`${MINI.name}:before`);
    const tunnel = quic.opened[0]!;
    // An EPIPE on the unix socket to the sidecar arrives as an 'error' event on the tunnel.
    const closed = NodeEvents.EventEmitter.once(first, "close");
    tunnel.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await closed;
    expect(uncaught.errors).toEqual([]);

    const second = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    expect(await echo(second, "after")).toBe(`${MINI.name}:after`);
    second.terminate();
  });

  it("closes the stream it was given when the client left before the transport answered", async () => {
    let answer!: (socket: NodeNet.Socket) => void;
    const transport: QuicTransport = {
      isUp: () => true,
      open: () => new Promise((resolve) => (answer = resolve)),
      close: async () => {},
    };
    await using relay = await startTestRelay({}, { quicTransport: transport });
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini);
    await mini.connect();

    const client = NodeNet.connect(relay.port, "127.0.0.1");
    client.on("error", ignore);
    await NodeEvents.EventEmitter.once(client, "connect");
    client.write(await captureClientHello(MINI.name));
    await expect.poll(() => answer !== undefined).toBe(true);
    client.destroy();
    await expect
      .poll(() => relay.log.events.some((event) => event.result === "client-closed"))
      .toBe(true);

    const [relayEnd, hostEnd] = await socketPair();
    const closed = NodeEvents.EventEmitter.once(hostEnd, "close");
    answer(relayEnd);
    await closed;
  });
});

/** A client that says hello for the mini host, then waits for the relay to log what it did. */
const helloAndWait = async (
  relay: Awaited<ReturnType<typeof startTestRelay>>,
  outcome: { readonly result: string } | { readonly ev: string },
) => {
  const client = NodeNet.connect(relay.port, "127.0.0.1");
  client.on("error", ignore);
  await NodeEvents.EventEmitter.once(client, "connect");
  client.write(await captureClientHello(MINI.name));
  await expect
    .poll(() =>
      relay.log.events.some((event) =>
        "result" in outcome ? event.result === outcome.result : event.ev === outcome.ev,
      ),
    )
    .toBe(true);
  client.destroy();
};

describe("a host the relay reaches over TCP and QUIC", () => {
  it("falls back to the mux link, not the pool and not offline, when QUIC refuses the stream", async () => {
    const behaviour = { up: true, refuse: true };
    const quic = localTransport(() => host, behaviour);
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    await host.connect();

    const ws = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    expect(await echo(ws, "mux")).toBe(`${MINI.name}:mux`);
    expect(relay.log.events.some((event) => event.ev === "quic-fallback")).toBe(true);
    expect(relay.log.events.find((event) => event.result === "spliced")).toMatchObject({
      transport: "mux",
    });
    expect(relay.log.events.some((event) => event.result === "host-offline")).toBe(false);
    ws.terminate();
  });

  it("prefers QUIC to a mux link while QUIC is up", async () => {
    const quic = localTransport(() => host, { up: true, refuse: false });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    await host.connect();

    const ws = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    expect(await echo(ws, "quic")).toBe(`${MINI.name}:quic`);
    expect(relay.log.events.find((event) => event.result === "spliced")).toMatchObject({
      transport: "quic",
    });
    expect(host.assignments).toEqual([]);
    ws.terminate();
  });
});

describe("when the relay counts a host as offline", () => {
  it("does so with no control socket, no mux link and no QUIC connection", async () => {
    const quic = localTransport(() => host, { up: false, refuse: false });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    using host = new FakeHost(MINI, relay.port, SECRETS.mini);
    await helloAndWait(relay, { result: "host-offline" });
    expect(quic.opened).toHaveLength(0);
  });

  it("does not while QUIC is up, even when it refuses this stream and no TCP link exists", async () => {
    const quic = localTransport(() => host, { up: true, refuse: true });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    using host = new FakeHost(MINI, relay.port, SECRETS.mini);
    await helloAndWait(relay, { ev: "client-queued" });
    expect(relay.log.events.some((event) => event.ev === "quic-fallback")).toBe(true);
    expect(relay.log.events.some((event) => event.result === "host-offline")).toBe(false);
  });

  it("keeps clients waiting when the control socket closes while QUIC is up", async () => {
    const quic = localTransport(() => host, { up: true, refuse: true });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    using host = new FakeHost(MINI, relay.port, SECRETS.mini, { answerDemand: false });
    await host.connect();
    const client = NodeNet.connect(relay.port, "127.0.0.1");
    client.on("error", ignore);
    await NodeEvents.EventEmitter.once(client, "connect");
    client.write(await captureClientHello(MINI.name));
    await expect
      .poll(() => relay.log.events.some((event) => event.ev === "client-queued"))
      .toBe(true);

    host.control!.terminate();
    await expect.poll(() => relay.log.events.some((event) => event.ev === "host-down")).toBe(true);
    expect(relay.log.events.some((event) => event.result === "host-offline")).toBe(false);
    client.destroy();
  });

  it("drops waiting clients when the control socket closes and QUIC is down", async () => {
    const quic = localTransport(() => host, { up: false, refuse: true });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    using host = new FakeHost(MINI, relay.port, SECRETS.mini, { answerDemand: false });
    await host.connect();
    const client = NodeNet.connect(relay.port, "127.0.0.1");
    client.on("error", ignore);
    await NodeEvents.EventEmitter.once(client, "connect");
    client.write(await captureClientHello(MINI.name));
    await expect
      .poll(() => relay.log.events.some((event) => event.ev === "client-queued"))
      .toBe(true);

    host.control!.terminate();
    await expect
      .poll(() => relay.log.events.some((event) => event.result === "host-offline"))
      .toBe(true);
    client.destroy();
  });

  it("does not while QUIC alone is up", async () => {
    const quic = localTransport(() => host, { up: true, refuse: false });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    using host = new FakeHost(MINI, relay.port, SECRETS.mini, { refill: false });
    const ws = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    expect(await echo(ws, "only quic")).toBe(`${MINI.name}:only quic`);
    expect(relay.log.events.some((event) => event.result === "host-offline")).toBe(false);
    ws.terminate();
  });
});

describe("draining a relay that carries QUIC streams", () => {
  it("lets a spliced QUIC stream finish, then closes", async () => {
    const quic = localTransport(() => mini, { up: true, refuse: false });
    const relay = await startTestRelay({}, { quicTransport: quic.transport });
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini, { refill: false });
    const ws = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    expect(await echo(ws, "one")).toBe(`${MINI.name}:one`);

    const drained = relay.relay.drain();
    expect(await echo(ws, "two")).toBe(`${MINI.name}:two`);
    ws.terminate();
    await drained;
  });

  it("drops a client whose stream opens after the drain began", async () => {
    let answer!: (socket: NodeNet.Socket | undefined) => void;
    const transport: QuicTransport = {
      isUp: () => true,
      open: () => new Promise((resolve) => (answer = resolve)),
      close: async () => {},
    };
    const relay = await startTestRelay({}, { quicTransport: transport });
    const client = NodeNet.connect(relay.port, "127.0.0.1");
    client.on("error", ignore);
    await NodeEvents.EventEmitter.once(client, "connect");
    client.write(await captureClientHello(MINI.name));
    await expect.poll(() => answer !== undefined).toBe(true);

    const drained = relay.relay.drain();
    const [relayEnd, hostEnd] = await socketPair();
    const tunnelClosed = NodeEvents.EventEmitter.once(hostEnd, "close");
    answer(relayEnd);
    await tunnelClosed;
    await drained;
    expect(relay.log.events.some((event) => event.result === "relay-draining")).toBe(true);
    expect(relay.log.events.some((event) => event.result === "spliced")).toBe(false);
  });
});

const binary = process.env.SNW_RELAY_QUIC_BINARY;

describe.skipIf(binary === undefined || !NodeFS.existsSync(binary))(
  "relay and host over real QUIC",
  () => {
    const startSidecar = () =>
      startQuicSidecar({
        binary: binary!,
        listen: { host: "127.0.0.1", port: 0 },
        tls: {
          key: Buffer.from(TEST_IDENTITIES.relayEndEntity.key),
          cert: Buffer.from(TEST_IDENTITIES.relayEndEntity.cert),
        },
        hosts: [{ name: MINI.name, secretSha256: sha256(SECRETS.mini) }],
        log: () => {},
      });

    /** The host sidecar as the server runs it: dial the relay, hand every stream to a unix socket. */
    const startHostSidecar = (directory: string, udpPort: number, secret: string) => {
      const certFile = NodePath.join(directory, "relay.crt");
      NodeFS.writeFileSync(certFile, TEST_IDENTITIES.relayEndEntity.cert);
      const socket = NodePath.join(directory, "host.sock");
      const child = NodeChildProcess.spawn(binary!, [], { stdio: ["pipe", "pipe", "inherit"] });
      child.stdin.write(
        `${JSON.stringify({
          role: "host",
          relay: `127.0.0.1:${udpPort}`,
          serverName: TEST_IDENTITIES.relay.name,
          secret,
          socket,
          caFiles: [certFile],
          retryBaseMs: 200,
        })}\n`,
      );
      return { child, socket };
    };

    it("routes a client through QUIC, then through TCP once the host's QUIC connection ends", async () => {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snw-quic-e2e-"));
      const sidecar = await startSidecar();
      await using relay = await startTestRelay({}, { quicTransport: sidecar });
      using mini = new FakeHost(MINI, relay.port, SECRETS.mini);
      await mini.connect();
      await mini.openStream();

      const host = startHostSidecar(directory, sidecar.udpPort, SECRETS.mini);
      const hostServer = NodeNet.createServer((socket) => {
        void readLine(socket).then(() => mini.serve(socket));
      });
      await new Promise<void>((resolve) => hostServer.listen(host.socket, resolve));
      try {
        await expect.poll(() => sidecar.isUp(MINI.name), { timeout: 10_000 }).toBe(true);

        const viaQuic = await openEcho(
          await connectPinned(relay.port, MINI.name, MINI_PIN),
          MINI.name,
        );
        expect(await echo(viaQuic, "quic")).toBe(`${MINI.name}:quic`);
        expect(relay.log.events.find((event) => event.result === "spliced")).toMatchObject({
          transport: "quic",
        });
        viaQuic.terminate();

        host.child.stdin.end();
        await expect.poll(() => sidecar.isUp(MINI.name), { timeout: 10_000 }).toBe(false);
        const viaTcp = await openEcho(
          await connectPinned(relay.port, MINI.name, MINI_PIN),
          MINI.name,
        );
        expect(await echo(viaTcp, "tcp")).toBe(`${MINI.name}:tcp`);
        expect(relay.log.events.filter((event) => event.result === "spliced").at(-1)).toMatchObject(
          {
            transport: "pool",
          },
        );
        viaTcp.terminate();
      } finally {
        host.child.kill();
        hostServer.close();
        await sidecar.close();
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    });

    it("never registers a host that sends the wrong secret", async () => {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snw-quic-e2e-"));
      const sidecar = await startSidecar();
      const host = startHostSidecar(directory, sidecar.udpPort, "not-the-secret");
      try {
        const reasons: Array<string> = [];
        host.child.stdout!.on("data", (chunk: Buffer) => {
          for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
            const event = JSON.parse(line) as { ev: string; reason?: string };
            if (event.ev === "dial-failed" && event.reason) reasons.push(event.reason);
          }
        });
        await expect.poll(() => reasons, { timeout: 10_000 }).toEqual(["unauthorized"]);
        expect(sidecar.isUp(MINI.name)).toBe(false);
      } finally {
        host.child.kill();
        await sidecar.close();
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    });
  },
);

describe("the QUIC offer in a host's upgrade answer", () => {
  const offerOnMux = async (port: number) => {
    const answer = await agentUpgrade(
      port,
      VPS_RELAY_STREAM_PATH,
      relayAuthorization(SECRETS.mini),
      VPS_RELAY_MUX_PROTOCOL,
    );
    if (answer.status !== 101 || !("socket" in answer)) throw new Error("no mux upgrade");
    answer.socket.destroy();
    return answer.headers[VPS_RELAY_QUIC_HEADER];
  };

  const offerOnControl = (port: number) =>
    new Promise<string | string[] | undefined>((resolve, reject) => {
      const control = new WebSocket(`wss://127.0.0.1:${port}${VPS_RELAY_CONTROL_PATH}`, {
        ...agentTlsOptions(port),
        headers: { authorization: relayAuthorization(SECRETS.mini) },
      });
      control.once("upgrade", (response) => {
        resolve(response.headers[VPS_RELAY_QUIC_HEADER]);
        control.terminate();
      });
      control.once("error", reject);
    });

  it("is made on the mux upgrade and the control socket when the relay has a transport", async () => {
    const quic = localTransport(() => undefined as never, { up: true, refuse: false });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    expect(await offerOnMux(relay.port)).toBe(VPS_RELAY_QUIC_OFFER);
    expect(await offerOnControl(relay.port)).toBe(VPS_RELAY_QUIC_OFFER);
  });

  it("is absent when the relay has no QUIC transport", async () => {
    await using relay = await startTestRelay();
    expect(await offerOnMux(relay.port)).toBeUndefined();
    expect(await offerOnControl(relay.port)).toBeUndefined();
  });
});

describe("a host from before the QUIC offer", () => {
  it("ignores the offer and is served over its mux link", async () => {
    const quic = localTransport(() => undefined as never, { up: false, refuse: false });
    await using relay = await startTestRelay({}, { quicTransport: quic.transport });
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    await host.connect();

    const ws = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    expect(await echo(ws, "old host")).toBe(`${MINI.name}:old host`);
    expect(quic.opened).toHaveLength(0);
    ws.terminate();
  });
});
