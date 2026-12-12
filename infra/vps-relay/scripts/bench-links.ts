// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-random -- measures the relay over real sockets in one process.
// Connection setup, throughput, and idle cost of the host-to-relay transport. Run it where loopback
// has a delay, or the numbers only show CPU: in Linux, `tc qdisc add dev lo root netem delay 75ms`
// gives a 150 ms round trip on every loopback connection, SYN included.
//   node scripts/bench-links.ts burst  <legacy|mux> [clients=64] [runs=3]
//   node scripts/bench-links.ts bulk   <legacy|mux> [MiB=32]
//   node scripts/bench-links.ts idle   <legacy|mux> [hosts=50]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  FakeHost,
  SECRETS,
  connectPinned,
  echo,
  openEcho,
  pinOfCertificate,
  startTestRelay,
} from "../test/harness.ts";
import { TEST_IDENTITIES } from "../test/certificates.ts";
import { sha256 } from "../src/config.ts";

const MINI = TEST_IDENTITIES.mini;
const PIN = pinOfCertificate(MINI.cert);

type Transport = "legacy" | "mux";
const POOL = 6;

interface BenchHost {
  readonly connect: () => Promise<void>;
  readonly close: () => void;
}

const startHost = async (
  transport: Transport,
  port: number,
  secret: string,
  name: string = MINI.name,
): Promise<BenchHost> => {
  if (transport === "legacy") {
    const host = new FakeHost({ ...MINI, name }, port, secret);
    await host.connect();
    await Promise.all(Array.from({ length: POOL }, () => host.openStream()));
    return host;
  }
  const { FakeMuxHost } = await import("../test/muxHost.ts");
  const host = new FakeMuxHost({ ...MINI, name }, port, secret, { links: 2 });
  await host.connect();
  return host;
};

const percentile = (sorted: ReadonlyArray<number>, fraction: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!;

const summary = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((a, b) => a - b);
  const round = (value: number) => Math.round(value);
  return sorted.length === 0
    ? "none"
    : `min ${round(sorted[0]!)}  p50 ${round(percentile(sorted, 0.5))}  p95 ${round(percentile(sorted, 0.95))}  max ${round(sorted.at(-1)!)} ms`;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const burst = async (transport: Transport, clients: number, runs: number) => {
  const all: Array<number> = [];
  let failures = 0;
  for (let run = 1; run <= runs; run++) {
    await using relay = await startTestRelay();
    const host = await startHost(transport, relay.port, SECRETS.mini);
    await sleep(1500);
    const started = performance.now();
    const results = await Promise.all(
      Array.from({ length: clients }, async () => {
        const begin = performance.now();
        try {
          const socket = await Promise.race([
            connectPinned(relay.port, MINI.name, PIN),
            sleep(30_000).then(() => Promise.reject(new Error("timeout"))),
          ]);
          const ms = performance.now() - begin;
          return { ms, socket };
        } catch {
          return null;
        }
      }),
    );
    const wall = performance.now() - started;
    const times = results.flatMap((result) => (result ? [result.ms] : []));
    failures += results.length - times.length;
    all.push(...times);
    process.stdout.write(
      `  run ${run}: ${times.length}/${clients} ok, ${summary(times)}, burst finished in ${Math.round(wall)} ms\n`,
    );
    for (const result of results) result?.socket.destroy();
    host.close();
  }
  process.stdout.write(
    `burst ${transport} x${clients}: ${summary(all)}${failures ? `, ${failures} failed` : ""}\n`,
  );
};

const bulk = async (transport: Transport, mebibytes: number) => {
  await using relay = await startTestRelay();
  const host = await startHost(transport, relay.port, SECRETS.mini);
  await sleep(500);
  const ws = await openEcho(await connectPinned(relay.port, MINI.name, PIN), MINI.name);
  const payload = Buffer.alloc(1 << 20, 7);
  await echo(ws, payload);
  const started = performance.now();
  for (let index = 0; index < mebibytes; index++) await echo(ws, payload);
  const seconds = (performance.now() - started) / 1000;
  process.stdout.write(
    `bulk ${transport}: ${mebibytes} MiB each way as 1 MiB echoes in ${seconds.toFixed(2)} s = ${((mebibytes * 2) / seconds).toFixed(1)} MiB/s total\n`,
  );
  ws.terminate();
  host.close();
};

const processStat = (pid: number) => {
  try {
    const status = NodeFS.readFileSync(`/proc/${pid}/status`, "utf8");
    const rss = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024;
    const fds = NodeFS.readdirSync(`/proc/${pid}/fd`).length;
    return { rssMiB: rss, fds };
  } catch {
    return { rssMiB: Number.NaN, fds: Number.NaN };
  }
};

const idle = async (transport: Transport, hostCount: number) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-idle-"));
  NodeFS.writeFileSync(NodePath.join(directory, "relay.crt"), TEST_IDENTITIES.relay.cert);
  NodeFS.writeFileSync(NodePath.join(directory, "relay.key"), TEST_IDENTITIES.relay.key);
  const hosts = Array.from({ length: hostCount }, (_, index) => ({
    name: `h${index}.snow.test`,
    secret: `${SECRETS.mini}-${index}`,
  }));
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  NodeFS.writeFileSync(
    NodePath.join(directory, "config.json"),
    JSON.stringify({
      listen: { host: "127.0.0.1", port },
      relayName: TEST_IDENTITIES.relay.name,
      tls: { certFile: "relay.crt", keyFile: "relay.key" },
      hooks: { databaseFile: ":memory:" },
      hosts: hosts.map((host) => ({
        name: host.name,
        secretSha256: sha256(host.secret).toString("hex"),
      })),
    }),
  );
  const child = NodeChildProcess.spawn(
    process.execPath,
    [NodePath.join(import.meta.dirname, "../src/main.ts"), NodePath.join(directory, "config.json")],
    { stdio: "ignore" },
  );
  try {
    await sleep(1500);
    const before = processStat(child.pid!);
    const started: Array<BenchHost> = [];
    for (const host of hosts)
      started.push(await startHost(transport, port, host.secret, host.name));
    await sleep(3000);
    const after = processStat(child.pid!);
    process.stdout.write(
      `idle ${transport} x${hostCount} hosts: relay RSS ${before.rssMiB.toFixed(0)} -> ${after.rssMiB.toFixed(0)} MiB, ` +
        `open fds ${before.fds} -> ${after.fds} (${((after.fds - before.fds) / hostCount).toFixed(1)} per host)\n`,
    );
    for (const host of started) host.close();
  } finally {
    child.kill();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
};

const [scenario, transport = "legacy", argument] = process.argv.slice(2);
if (transport !== "legacy" && transport !== "mux") throw new Error(`transport: ${transport}`);
process.stdout.write(`node ${process.version}\n`);
if (scenario === "burst")
  await burst(transport, Number(argument ?? 64), Number(process.argv[5] ?? 3));
else if (scenario === "bulk") await bulk(transport, Number(argument ?? 32));
else if (scenario === "idle") await idle(transport, Number(argument ?? 50));
else throw new Error("usage: bench-links.ts <burst|bulk|idle> <legacy|mux> [n]");
process.exit(0);
