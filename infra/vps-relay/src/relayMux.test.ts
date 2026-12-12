// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- exercises the mux transport over real loopback sockets.
import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";
import type * as NodeTls from "node:tls";

import { VPS_RELAY_MUX_PROTOCOL, VPS_RELAY_STREAM_PATH } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { FakeMuxHost } from "../test/muxHost.ts";
import {
  FakeHost,
  SECRETS,
  agentUpgrade,
  captureClientHello,
  connectPinned,
  connectRaw,
  echo,
  openEcho,
  pinOfCertificate,
  relayAuthorization,
  relayRequest,
  startTestRelay,
} from "../test/harness.ts";
import { TEST_IDENTITIES } from "../test/certificates.ts";

const MINI = TEST_IDENTITIES.mini;
const MBP = TEST_IDENTITIES.mbp;
const MINI_PIN = pinOfCertificate(MINI.cert);
const ignore = () => {};

const echoClient = async (port: number, name: string = MINI.name, pin: string = MINI_PIN) => {
  const socket = await connectPinned(port, name, pin);
  return { socket, ws: await openEcho(socket, name) };
};

describe("a mux host", () => {
  it("is served with no pool and no demand round trip", async () => {
    await using relay = await startTestRelay();
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    const up = relay.log.next((event) => event.ev === "host-up");
    await host.connect();
    expect(await up).toMatchObject({ host: MINI.name, transport: "mux", links: 1 });

    const { ws } = await echoClient(relay.port);
    expect(await echo(ws, "hi")).toBe(`${MINI.name}:hi`);
    expect(host.assignments).toEqual([
      expect.objectContaining({ serverName: MINI.name, clientAddress: "127.0.0.1" }),
    ]);
    expect(relay.log.events.some((event) => event.ev === "demand")).toBe(false);
    expect(relay.log.events.find((event) => event.result === "spliced")).toMatchObject({
      link: 1,
      sni: MINI.name,
    });
    ws.terminate();
  });

  it("holds 240 streams open at once on one link, all echoing together", async () => {
    await using relay = await startTestRelay();
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    await host.connect();
    // macOS caps the accept backlog at 128, so connect in waves; every stream stays open.
    const sockets: Array<Awaited<ReturnType<typeof echoClient>>> = [];
    for (let wave = 0; wave < 8; wave++) {
      sockets.push(
        ...(await Promise.all(Array.from({ length: 30 }, () => echoClient(relay.port)))),
      );
    }
    const replies = await Promise.all(sockets.map(({ ws }, index) => echo(ws, `n${index}`)));
    expect(replies.every((reply, index) => reply === `${MINI.name}:n${index}`)).toBe(true);
    expect(host.sessions.values().next().value!.streamCount).toBe(240);
    expect(relay.log.events.some((event) => event.ev === "demand")).toBe(false);
    for (const { ws } of sockets) ws.terminate();
    await host.changes.when(() => host.sessions.values().next().value!.streamCount === 0);
  });

  it("keeps a client that stops reading from slowing another, and loses none of its bytes", async () => {
    await using relay = await startTestRelay();
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    await host.connect();
    const slow = await echoClient(relay.port);
    const quick = await echoClient(relay.port);

    const big = Buffer.alloc(8 << 20, 5);
    slow.socket.pause();
    const reply = NodeEvents.EventEmitter.once(slow.ws, "message");
    await new Promise<void>((resolve) => slow.ws.send(big, () => resolve()));
    // The slow client reads nothing, so its echo cannot finish. The quick client must not wait for it.
    expect(await echo(quick.ws, "fast")).toBe(`${MINI.name}:fast`);

    slow.socket.resume();
    const [data] = (await reply) as [Buffer];
    expect(data.equals(big)).toBe(true);
    slow.ws.terminate();
    quick.ws.terminate();
  });

  it("spreads streams over two links and keeps serving when one link goes", async () => {
    await using relay = await startTestRelay();
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini, { links: 2 });
    await host.connect();
    const clients = await Promise.all(Array.from({ length: 10 }, () => echoClient(relay.port)));
    const used = new Set(
      relay.log.events.filter((event) => event.result === "spliced").map((event) => event.link),
    );
    expect(used).toEqual(new Set([1, 2]));

    const [first] = host.sessions;
    const down = relay.log.next((event) => event.ev === "link-down");
    first!.close();
    expect(await down).toMatchObject({ links: 1 });
    const survivor = await echoClient(relay.port);
    expect(await echo(survivor.ws, "still up")).toBe(`${MINI.name}:still up`);
    expect(relay.log.events.some((event) => event.ev === "host-down")).toBe(false);
    for (const { ws } of [...clients, survivor]) ws.terminate();
  });

  it("closes the link that has been silent longest when a third one arrives", async () => {
    await using relay = await startTestRelay();
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini, {
      limits: { pingIntervalMs: 20 },
    });
    const active = await host.dial();
    // A second link that never speaks. It is younger than the first, which keeps pinging.
    const answer = await agentUpgrade(
      relay.port,
      VPS_RELAY_STREAM_PATH,
      relayAuthorization(SECRETS.mini),
      VPS_RELAY_MUX_PROTOCOL,
    );
    if (answer.status !== 101 || !("socket" in answer)) {
      throw new Error(`mux refused with ${answer.status}`);
    }
    answer.socket.resume();
    const silentGone = NodeEvents.EventEmitter.once(answer.socket, "close");
    const answered = host.pongs;
    await host.changes.when(() => host.pongs >= answered + 2);
    const evicted = relay.log.next((event) => event.ev === "link-evicted");
    await host.dial();
    expect(await evicted).toMatchObject({ link: 2 });
    await silentGone;
    expect(active.closed).toBe(false);
    expect(host.sessions.size).toBe(2);
  });

  it("resets its clients when the link drops, and serves them again once a new link is up", async () => {
    await using relay = await startTestRelay();
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    await host.connect();
    const clients = await Promise.all(Array.from({ length: 3 }, () => echoClient(relay.port)));
    const gone = clients.map(({ socket }) => NodeEvents.EventEmitter.once(socket, "close"));
    const [session] = host.sessions;
    const down = relay.log.next((event) => event.ev === "host-down");
    session!.close();
    await Promise.all(gone);
    expect(await down).toMatchObject({ host: MINI.name });
    expect(await connectRaw(relay.port, await captureClientHello(MINI.name))).toEqual({
      received: 0,
    });

    await host.dial();
    const again = await echoClient(relay.port);
    expect(await echo(again.ws, "back")).toBe(`${MINI.name}:back`);
    again.ws.terminate();
  });

  it("queues a client at the stream limit, serves it when a stream ends, and drops it on timeout", async () => {
    await using relay = await startTestRelay({ maxLinkStreams: 2, waitTimeoutMs: 400 });
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    await host.connect();
    const first = await echoClient(relay.port);
    const second = await echoClient(relay.port);

    const queuedAt = relay.log.next((event) => event.ev === "client-queued");
    const queued = echoClient(relay.port);
    await queuedAt;
    first.ws.terminate();
    const third = await queued;
    expect(await echo(third.ws, "got in")).toBe(`${MINI.name}:got in`);

    expect(await connectRaw(relay.port, await captureClientHello(MINI.name))).toEqual({
      received: 0,
    });
    expect(relay.log.events.at(-1)).toMatchObject({ result: "wait-timeout" });
    second.ws.terminate();
    third.ws.terminate();
  });

  it("resets a stream that carries nothing past the idle limit", async () => {
    await using relay = await startTestRelay({
      streamIdleMs: 120,
      muxPingIntervalMs: 20,
      muxDeadAfterMs: 5_000,
    });
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    await host.connect();
    const socket = await connectPinned(relay.port, MINI.name, MINI_PIN);
    await NodeEvents.EventEmitter.once(socket, "close");
    expect(relay.log.events.some((event) => event.ev === "host-down")).toBe(false);
    const other = await echoClient(relay.port);
    expect(await echo(other.ws, "alive")).toBe(`${MINI.name}:alive`);
    other.ws.terminate();
  });

  it("is dropped when it stops answering PING, and its clients are closed", async () => {
    await using relay = await startTestRelay({ muxPingIntervalMs: 20, muxDeadAfterMs: 150 });
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    await host.connect();
    const client = await echoClient(relay.port);
    const clientGone = NodeEvents.EventEmitter.once(client.socket, "close");
    const down = relay.log.next((event) => event.ev === "link-down");
    host.freeze();
    expect(await down).toMatchObject({ host: MINI.name, reason: "dead" });
    await clientGone;
    expect(await connectRaw(relay.port, await captureClientHello(MINI.name))).toEqual({
      received: 0,
    });
  });

  it("learns of held webhooks over the link, now and when it attaches", async () => {
    await using relay = await startTestRelay();
    const post = () =>
      relayRequest(relay.port, {
        method: "POST",
        path: `/v1/hooks/${MINI.name}/hook-1/token-1`,
        body: Buffer.from("{}"),
      });
    expect((await post()).status).toBe(202);
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    const atAttach = NodeEvents.EventEmitter.once(host.notices, "hooks-pending");
    await host.connect();
    expect(await atAttach).toEqual([1]);

    const live = NodeEvents.EventEmitter.once(host.notices, "hooks-pending");
    expect((await post()).status).toBe(202);
    expect(await live).toEqual([2]);
  });

  it("is refused with 401 for a wrong secret and 404 for another path", async () => {
    await using relay = await startTestRelay();
    expect(
      (
        await agentUpgrade(
          relay.port,
          VPS_RELAY_STREAM_PATH,
          relayAuthorization("wrong"),
          VPS_RELAY_MUX_PROTOCOL,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await agentUpgrade(
          relay.port,
          "/v1/agent/elsewhere",
          relayAuthorization(SECRETS.mini),
          VPS_RELAY_MUX_PROTOCOL,
        )
      ).status,
    ).toBe(404);
  });
});

describe("old and new hosts and relays", () => {
  it("answers 400 to the mux token when mux is off, so a new host falls back", async () => {
    await using relay = await startTestRelay({}, { mux: false });
    expect(
      (
        await agentUpgrade(
          relay.port,
          VPS_RELAY_STREAM_PATH,
          relayAuthorization(SECRETS.mini),
          VPS_RELAY_MUX_PROTOCOL,
        )
      ).status,
    ).toBe(400);
    using legacy = new FakeHost(MINI, relay.port, SECRETS.mini);
    await legacy.connect();
    await legacy.openStream();
    const { ws } = await echoClient(relay.port);
    expect(await echo(ws, "pool")).toBe(`${MINI.name}:pool`);
    ws.terminate();
  });

  it("serves an old pooled host and a new mux host side by side", async () => {
    await using relay = await startTestRelay();
    using legacy = new FakeHost(MINI, relay.port, SECRETS.mini);
    using mux = new FakeMuxHost(MBP, relay.port, SECRETS.mbp);
    await Promise.all([legacy.connect(), mux.connect()]);
    await legacy.openStream();
    const toMini = await echoClient(relay.port);
    const toMbp = await echoClient(relay.port, MBP.name, pinOfCertificate(MBP.cert));
    expect(await echo(toMini.ws, "a")).toBe(`${MINI.name}:a`);
    expect(await echo(toMbp.ws, "b")).toBe(`${MBP.name}:b`);
    expect(relay.log.events.filter((event) => event.ev === "host-up")).toEqual([
      expect.objectContaining({ host: MINI.name, transport: "pool" }),
      expect.objectContaining({ host: MBP.name, transport: "mux" }),
    ]);
    toMini.ws.terminate();
    toMbp.ws.terminate();
  });
});

describe("draining", () => {
  it("stops new clients and mux upgrades, lets open streams finish, then closes the links", async () => {
    await using relay = await startTestRelay({ drainGraceMs: 5_000 });
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    await host.connect();
    const client = await echoClient(relay.port);

    const drained = relay.relay.drain();
    await host.changes.when(() => host.drains === 1);
    expect(await echo(client.ws, "still open")).toBe(`${MINI.name}:still open`);
    expect(
      (
        await agentUpgrade(
          relay.port,
          VPS_RELAY_STREAM_PATH,
          relayAuthorization(SECRETS.mini),
          VPS_RELAY_MUX_PROTOCOL,
        ).catch(() => ({ status: 0 }))
      ).status,
    ).not.toBe(101);

    client.ws.close();
    await drained;
    expect(host.closes).toContain("drained");
  });

  it("closes the links after the grace period even when a stream stays open", async () => {
    await using relay = await startTestRelay({ drainGraceMs: 150 });
    using host = new FakeMuxHost(MINI, relay.port, SECRETS.mini);
    await host.connect();
    const client = await echoClient(relay.port);
    const clientGone = NodeEvents.EventEmitter.once(client.socket as NodeTls.TLSSocket, "close");
    // The client never closes, so drain returns only because its grace period ended.
    await relay.relay.drain();
    await clientGone;
  });
});

describe("behind a front proxy", () => {
  /** Puts a PROXY v1 line ahead of every connection, as nginx `stream` does with `proxy_protocol on`. */
  const frontProxy = async (relayPort: number, address: string) => {
    const server = NodeNet.createServer((client) => {
      const upstream = NodeNet.connect(relayPort, "127.0.0.1");
      upstream.setNoDelay(true);
      upstream.write(`PROXY TCP4 ${address} 127.0.0.1 40000 443\r\n`);
      client.pipe(upstream);
      upstream.pipe(client);
      client.on("error", ignore);
      upstream.on("error", ignore);
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
    });
    server.listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(server, "listening");
    return {
      port: (server.address() as NodeNet.AddressInfo).port,
      close: () => server.close(),
    };
  };

  it("reports the client address the proxy names, to the host and in the log", async () => {
    await using relay = await startTestRelay({}, { proxyProtocol: true });
    const front = await frontProxy(relay.port, "203.0.113.9");
    try {
      using host = new FakeMuxHost(MINI, front.port, SECRETS.mini);
      await host.connect();
      const { ws } = await echoClient(front.port);
      expect(await echo(ws, "x")).toBe(`${MINI.name}:x`);
      expect(host.assignments[0]).toMatchObject({ clientAddress: "203.0.113.9" });
      expect(relay.log.events.find((event) => event.result === "spliced")).toMatchObject({
        from: "203.0.113.9",
      });
      ws.terminate();
    } finally {
      front.close();
    }
  });

  it("closes a connection that skips the PROXY line, and one that sends a bad line", async () => {
    await using relay = await startTestRelay({}, { proxyProtocol: true });
    expect(await connectRaw(relay.port, await captureClientHello(MINI.name))).toEqual({
      received: 0,
    });
    expect(await connectRaw(relay.port, Buffer.from("PROXY TCP4 nonsense\r\n"))).toEqual({
      received: 0,
    });
    expect(
      relay.log.events.filter((event) => event.ev === "client").map((event) => event.result),
    ).toEqual(["proxy-protocol", "proxy-protocol"]);
  });

  it("refuses a PROXY line from a public client when the relay is not behind a proxy", async () => {
    await using relay = await startTestRelay();
    const line = Buffer.from("PROXY TCP4 203.0.113.9 127.0.0.1 40000 443\r\n");
    const hello = await captureClientHello(MINI.name);
    expect(await connectRaw(relay.port, Buffer.concat([line, hello]))).toEqual({ received: 0 });
    expect(relay.log.events.find((event) => event.ev === "client")).toMatchObject({
      result: "not-tls-handshake",
      from: "127.0.0.1",
    });
  });

  it("logs the address the proxy names for a rejected agent too", async () => {
    await using relay = await startTestRelay({}, { proxyProtocol: true });
    const front = await frontProxy(relay.port, "203.0.113.9");
    try {
      expect(await agentUpgrade(front.port, VPS_RELAY_STREAM_PATH, undefined)).toEqual({
        status: 401,
      });
      expect(relay.log.events.find((event) => event.ev === "agent-reject")).toMatchObject({
        from: "203.0.113.9",
      });
    } finally {
      front.close();
    }
  });

  it("reads a PROXY line that arrives in pieces, with the ClientHello right behind it", async () => {
    await using relay = await startTestRelay({}, { proxyProtocol: true });
    const hello = await captureClientHello(MINI.name);
    const socket = NodeNet.connect(relay.port, "127.0.0.1");
    socket.on("error", ignore);
    socket.setNoDelay(true);
    await NodeEvents.EventEmitter.once(socket, "connect");
    const line = Buffer.from("PROXY TCP4 198.51.100.7 127.0.0.1 1 443\r\n");
    await new Promise<void>((resolve) => socket.write(line.subarray(0, 8), () => resolve()));
    socket.write(Buffer.concat([line.subarray(8), hello]));
    await relay.log.next((event) => event.result === "host-offline");
    expect(relay.log.events.at(-1)).toMatchObject({ from: "198.51.100.7", sni: MINI.name });
    socket.destroy();
  });
});
