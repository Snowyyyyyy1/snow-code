// oxlint-disable effecttsgo/node-builtin-import -- a loopback measurement over real sockets.
// Measures what the relay process adds on loopback: WebSocket echo round trips to a host that
// terminates TLS in-process, reached directly or through the relay. Not a network measurement.
//   node scripts/bench.ts [runs]
import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";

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

const MINI = TEST_IDENTITIES.mini;
const PIN = pinOfCertificate(MINI.cert);
const CASES = [
  { label: "64 B", bytes: 64, rounds: 2000, warmup: 200 },
  { label: "1 MiB", bytes: 1 << 20, rounds: 60, warmup: 10 },
] as const;

const median = (values: Array<number>) => values.toSorted((a, b) => a - b)[values.length >> 1]!;

const measure = async (port: number) => {
  const ws = await openEcho(await connectPinned(port, MINI.name, PIN), MINI.name);
  const result: Record<string, number> = {};
  for (const { label, bytes, rounds, warmup } of CASES) {
    const payload = Buffer.alloc(bytes, 7);
    const times: Array<number> = [];
    for (let round = 0; round < warmup + rounds; round++) {
      const started = performance.now();
      await echo(ws, payload);
      if (round >= warmup) times.push(performance.now() - started);
    }
    result[label] = Number(median(times).toFixed(3));
  }
  ws.terminate();
  return result;
};

const runs = Number(process.argv[2] ?? 3);
await using relay = await startTestRelay();
using host = new FakeHost(MINI, relay.port, SECRETS.mini);
await host.connect();
await host.openStream();
const direct = NodeNet.createServer((socket) => host.serve(socket)).listen(0, "127.0.0.1");
await NodeEvents.EventEmitter.once(direct, "listening");
const directPort = (direct.address() as NodeNet.AddressInfo).port;

process.stdout.write(`node ${process.version}, p50 round trip in ms, ${runs} runs\n`);
for (let run = 1; run <= runs; run++) {
  const viaDirect = await measure(directPort);
  const viaRelay = await measure(relay.port);
  for (const { label } of CASES) {
    process.stdout.write(
      `run ${run} ${label.padEnd(6)} direct ${viaDirect[label]}  relayed ${viaRelay[label]}\n`,
    );
  }
}
direct.close();
