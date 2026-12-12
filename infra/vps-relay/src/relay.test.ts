// oxlint-disable effecttsgo/node-builtin-import -- exercises the relay over real loopback sockets.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import { VPS_RELAY_CONTROL_PATH, VPS_RELAY_STREAM_PATH } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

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
  refragment,
  relayAuthorization,
  startTestRelay,
} from "../test/harness.ts";
import { TEST_IDENTITIES } from "../test/certificates.ts";
import { parseRelayConfig, sha256 } from "./config.ts";

const MINI = TEST_IDENTITIES.mini;
const MBP = TEST_IDENTITIES.mbp;
const MINI_PIN = pinOfCertificate(MINI.cert);
const MBP_PIN = pinOfCertificate(MBP.cert);

describe("host secrets", () => {
  it("are stored only as SHA-256, and the secret command prints a matching entry", () => {
    const output = NodeChildProcess.execFileSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "main.ts"), "secret", "Mini.Snow.Test"],
      { encoding: "utf8" },
    );
    const [, secret, , entryJson] = output.split("\n").map((line) => line.trim());
    const entry = JSON.parse(entryJson!) as { name: string; secretSha256: string };
    expect(entry).toEqual({ name: MINI.name, secretSha256: sha256(secret!).toString("hex") });

    const config = JSON.stringify({
      listen: { host: "127.0.0.1", port: 443 },
      relayName: TEST_IDENTITIES.relay.name,
      tls: { certFile: "relay.crt", keyFile: "relay.key" },
      hosts: [entry],
    });
    expect(() => parseRelayConfig(config.replace(entry.secretSha256, secret!), "/")).toThrow();
  });

  it("must be distinct per host", () => {
    const hash = sha256(SECRETS.mini).toString("hex");
    const config = JSON.stringify({
      listen: { host: "127.0.0.1", port: 443 },
      relayName: TEST_IDENTITIES.relay.name,
      tls: { certFile: "relay.crt", keyFile: "relay.key" },
      hosts: [
        { name: MINI.name, secretSha256: hash },
        { name: MBP.name, secretSha256: hash },
      ],
    });
    expect(() => parseRelayConfig(config, "/")).toThrow(/share a secret/);
  });
});

describe("hook inbox config", () => {
  const withCertificates = (run: (directory: string) => void) => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vps-relay-config-"));
    try {
      NodeFS.writeFileSync(NodePath.join(directory, "relay.crt"), TEST_IDENTITIES.relay.cert);
      NodeFS.writeFileSync(NodePath.join(directory, "relay.key"), TEST_IDENTITIES.relay.key);
      run(directory);
    } finally {
      NodeFS.rmSync(directory, { recursive: true });
    }
  };
  const configText = (hooks?: unknown) =>
    JSON.stringify({
      listen: { host: "127.0.0.1", port: 443 },
      relayName: TEST_IDENTITIES.relay.name,
      tls: { certFile: "relay.crt", keyFile: "relay.key" },
      hosts: [],
      ...(hooks === undefined ? {} : { hooks }),
    });

  it("keeps held webhooks in hooks.sqlite beside the config file by default", () => {
    withCertificates((directory) => {
      expect(parseRelayConfig(configText(), directory).hooks.databaseFile).toBe(
        NodePath.join(directory, "hooks.sqlite"),
      );
    });
  });

  it("resolves a relative databaseFile against the config file and keeps an absolute one", () => {
    withCertificates((directory) => {
      expect(
        parseRelayConfig(configText({ databaseFile: "data/held.sqlite" }), directory).hooks
          .databaseFile,
      ).toBe(NodePath.join(directory, "data/held.sqlite"));
      expect(
        parseRelayConfig(configText({ databaseFile: "/var/lib/relay/held.sqlite" }), directory)
          .hooks.databaseFile,
      ).toBe("/var/lib/relay/held.sqlite");
    });
  });

  it("rejects an empty databaseFile", () => {
    withCertificates((directory) => {
      expect(() => parseRelayConfig(configText({ databaseFile: "" }), directory)).toThrow();
    });
  });
});

describe("agent authentication", () => {
  it("rejects a missing header, the Bearer scheme, and a wrong secret, and logs no secret", async () => {
    await using relay = await startTestRelay();
    for (const path of [VPS_RELAY_CONTROL_PATH, VPS_RELAY_STREAM_PATH]) {
      expect((await agentUpgrade(relay.port, path, undefined)).status).toBe(401);
      expect((await agentUpgrade(relay.port, path, `Bearer ${SECRETS.mini}`)).status).toBe(401);
      expect((await agentUpgrade(relay.port, path, relayAuthorization("wrong"))).status).toBe(401);
    }
    const reasons = relay.log.events.filter((event) => event.ev === "agent-reject");
    expect(reasons.map((event) => event.reason)).toEqual([
      "missing",
      "scheme",
      "secret",
      "missing",
      "scheme",
      "secret",
    ]);
    const logged = JSON.stringify(relay.log.events);
    expect(logged).not.toContain(SECRETS.mini);
    expect(logged).not.toContain("wrong");
  });

  it("accepts the SnowRelay secret and binds it to that host's name only", async () => {
    await using relay = await startTestRelay();
    // A host holding mini's secret, trying to serve mbp's name and key.
    using impostor = new FakeHost(MBP, relay.port, SECRETS.mini);
    const up = relay.log.next((event) => event.ev === "host-up");
    await impostor.connect();
    expect(await up).toMatchObject({ host: MINI.name });
    await impostor.openStream();

    const hello = await captureClientHello(MBP.name);
    expect(await connectRaw(relay.port, hello)).toEqual({ received: 0 });
    expect(relay.log.events.at(-1)).toMatchObject({ result: "host-offline", sni: MBP.name });
    expect(impostor.assignments).toEqual([]);
  });

  it("serves the agent endpoints over TLS 1.3 only", async () => {
    await using relay = await startTestRelay();
    const socket = NodeTls.connect({
      host: "127.0.0.1",
      port: relay.port,
      servername: TEST_IDENTITIES.relay.name,
      ca: TEST_IDENTITIES.relay.cert,
      maxVersion: "TLSv1.2",
    });
    const [error] = (await NodeEvents.EventEmitter.once(socket, "error")) as [
      NodeJS.ErrnoException,
    ];
    expect(error.code).toMatch(/PROTOCOL_VERSION|VERSION/);
  });

  it("lets a newer control socket replace the older one", async () => {
    await using relay = await startTestRelay();
    using first = new FakeHost(MINI, relay.port, SECRETS.mini);
    using second = new FakeHost(MINI, relay.port, SECRETS.mini);
    await first.connect();
    const firstClosed = NodeEvents.EventEmitter.once(first.control!, "close");
    const replaced = relay.log.next((event) => event.ev === "host-up" && event.replaced === true);
    await second.connect();
    await replaced;
    await firstClosed;
    expect(relay.log.events.some((event) => event.ev === "host-down")).toBe(false);
  });

  it("caps idle streams per host", async () => {
    await using relay = await startTestRelay({ maxIdleStreams: 1 });
    using host = new FakeHost(MINI, relay.port, SECRETS.mini);
    await host.connect();
    await host.openStream();
    await expect(host.openStream()).rejects.toThrow("429");
  });
});

describe("client routing", () => {
  it("closes clients at once, sending no TLS bytes, for an offline host, an unknown name, or no SNI", async () => {
    await using relay = await startTestRelay({ waitTimeoutMs: 60_000 });
    for (const serverName of [MINI.name, "other.snow.test", undefined]) {
      expect(await connectRaw(relay.port, await captureClientHello(serverName))).toEqual({
        received: 0,
      });
    }
    expect(
      relay.log.events.filter((event) => event.ev === "client").map((event) => event.result),
    ).toEqual(["host-offline", "unknown-host", "no-sni"]);
  });

  it("routes each client by SNI to its own host, which proves its key and echoes", async () => {
    await using relay = await startTestRelay();
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini);
    using mbp = new FakeHost(MBP, relay.port, SECRETS.mbp);
    await Promise.all([mini.connect(), mbp.connect()]);
    await Promise.all([mini.openStream(), mbp.openStream()]);

    const toMini = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    const toMbp = await openEcho(await connectPinned(relay.port, MBP.name, MBP_PIN), MBP.name);
    expect(await echo(toMini, "hi")).toBe(`${MINI.name}:hi`);
    expect(await echo(toMbp, "hi")).toBe(`${MBP.name}:hi`);
    expect(mini.assignments).toEqual([
      expect.objectContaining({ serverName: MINI.name, clientAddress: "127.0.0.1" }),
    ]);
    expect(mbp.assignments).toEqual([expect.objectContaining({ serverName: MBP.name })]);
    toMini.terminate();
    toMbp.terminate();
  });

  it("routes a ClientHello split into many TLS records and TCP writes", async () => {
    await using relay = await startTestRelay();
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini);
    await mini.connect();
    await mini.openStream();

    const [clientEnd, wireEnd] = NodeStream.duplexPair();
    const client = NodeTls.connect({
      socket: clientEnd,
      servername: MINI.name,
      rejectUnauthorized: false,
      ALPNProtocols: ["http/1.1"],
    });
    const raw = NodeNet.connect(relay.port, "127.0.0.1");
    raw.setNoDelay(true);
    await NodeEvents.EventEmitter.once(raw, "connect");
    const [first] = (await NodeEvents.EventEmitter.once(wireEnd, "data")) as [Buffer];
    const records = refragment(first, 60);
    for (const record of records) {
      await new Promise<void>((resolve) => raw.write(record, () => resolve()));
    }
    raw.pipe(wireEnd);
    wireEnd.pipe(raw);
    await NodeEvents.EventEmitter.once(client, "secureConnect");
    expect(pinOfCertificate(client.getPeerCertificate().raw)).toBe(MINI_PIN);
    const ws = await openEcho(client, MINI.name);
    expect(await echo(ws, "split")).toBe(`${MINI.name}:split`);
    expect(records.length).toBeGreaterThan(5);
    expect(relay.log.events.find((event) => event.result === "spliced")).toMatchObject({
      helloBytes: first.length - 5,
    });
    ws.terminate();
  });

  it("keeps other clients working when one disconnects", async () => {
    await using relay = await startTestRelay();
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini);
    await mini.connect();
    await mini.openStream();
    const first = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    const second = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);

    const ended = relay.log.next((event) => event.ev === "splice-end");
    first.terminate();
    expect(await ended).toMatchObject({ sni: MINI.name });
    expect(await echo(second, "still here")).toBe(`${MINI.name}:still here`);
    second.terminate();
  });

  it("asks for a stream when the pool is empty, assigns it, and takes the refilled pool", async () => {
    await using relay = await startTestRelay();
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini, { refill: false });
    await mini.connect();

    const demanded = relay.log.next((event) => event.ev === "demand");
    const pending = connectPinned(relay.port, MINI.name, MINI_PIN);
    expect(await demanded).toMatchObject({ host: MINI.name, count: 1 });
    const first = await openEcho(await pending, MINI.name);
    expect(await echo(first, "a")).toBe(`${MINI.name}:a`);
    expect(mini.demands).toEqual([1]);

    const refilled = relay.log.next((event) => event.ev === "stream-idle");
    await mini.openStream();
    expect(await refilled).toMatchObject({ idle: 1 });
    const second = await openEcho(await connectPinned(relay.port, MINI.name, MINI_PIN), MINI.name);
    expect(await echo(second, "b")).toBe(`${MINI.name}:b`);
    expect(mini.demands).toEqual([1]);
    expect(mini.assignments).toHaveLength(2);
    first.terminate();
    second.terminate();
  });

  it("closes a waiting client when the queue is full", async () => {
    await using relay = await startTestRelay({ maxWaitingClients: 1, waitTimeoutMs: 60_000 });
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini, { answerDemand: false });
    await mini.connect();
    const hello = await captureClientHello(MINI.name);

    const queued = relay.log.next((event) => event.ev === "demand");
    const waiting = connectRaw(relay.port, hello);
    await queued;
    expect(await connectRaw(relay.port, hello)).toEqual({ received: 0 });
    expect(relay.log.events.at(-1)).toMatchObject({ result: "queue-full" });

    const offline = relay.log.next((event) => event.ev === "client");
    mini.close();
    expect(await offline).toMatchObject({ result: "host-offline" });
    expect(await waiting).toEqual({ received: 0 });
  });

  it("closes a waiting client after the wait timeout", async () => {
    await using relay = await startTestRelay({ waitTimeoutMs: 20 });
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini, { answerDemand: false });
    await mini.connect();
    expect(await connectRaw(relay.port, await captureClientHello(MINI.name))).toEqual({
      received: 0,
    });
    expect(relay.log.events.at(-1)).toMatchObject({ result: "wait-timeout" });
  });

  it("closes a client that never finishes its ClientHello", async () => {
    await using relay = await startTestRelay({ helloTimeoutMs: 20 });
    const hello = await captureClientHello(MINI.name);
    expect(await connectRaw(relay.port, hello.subarray(0, 40))).toEqual({ received: 0 });
    expect(relay.log.events.at(-1)).toMatchObject({ result: "hello-timeout" });
  });
});

describe("host liveness", () => {
  it("notices a host that stops answering pings and drops its idle streams", async () => {
    await using relay = await startTestRelay({ keepaliveIntervalMs: 50 });
    using mini = new FakeHost(MINI, relay.port, SECRETS.mini);
    await mini.connect();
    await mini.openStream();

    const down = relay.log.next((event) => event.ev === "host-down");
    mini.answerPings = false;
    expect(await down).toMatchObject({ host: MINI.name, idle: 1 });
    expect(await connectRaw(relay.port, await captureClientHello(MINI.name))).toEqual({
      received: 0,
    });
  });
});
