// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- times one stream over a simulated long path.
// Shows what receive-window growth buys: with the 256 KiB starting window alone, a stream moves at
// most 256 KiB per round trip.   node scripts/bench-window.ts [oneWayMs=75] [MiB=16]
import * as NodeCrypto from "node:crypto";
import * as NodeStream from "node:stream";

import { MuxSession, type MuxStream } from "@t3tools/shared/relayMux";

const oneWayMs = Number(process.argv[2] ?? 75);
const mebibytes = Number(process.argv[3] ?? 16);

const delayedPair = (): [NodeStream.Duplex, NodeStream.Duplex] => {
  const ends: Array<NodeStream.Duplex> = [];
  const make = (other: () => NodeStream.Duplex) =>
    new NodeStream.Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        setTimeout(() => other().push(chunk), oneWayMs);
        done();
      },
    });
  ends.push(
    make(() => ends[1]!),
    make(() => ends[0]!),
  );
  return [ends[0]!, ends[1]!];
};

const run = async (maxWindowBytes: number) => {
  const [relaySocket, hostSocket] = delayedPair();
  let received = 0;
  let finished!: () => void;
  const done = new Promise<void>((resolve) => (finished = resolve));
  let hostEnd!: MuxStream;
  const limits = { maxWindowBytes };
  const host = new MuxSession({
    socket: hostSocket,
    role: "host",
    limits,
    onStream: (stream) => {
      hostEnd = stream;
      stream.on("error", () => {});
      stream.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received >= mebibytes << 20) finished();
      });
    },
    onClose: () => {},
  });
  const relay = new MuxSession({ socket: relaySocket, role: "relay", limits, onClose: () => {} });
  await new Promise((resolve) => setTimeout(resolve, oneWayMs * 3));
  const stream = relay.openStream(Buffer.from("{}"));
  stream.on("error", () => {});
  const chunk = NodeCrypto.randomBytes(1 << 20);
  const started = performance.now();
  for (let index = 0; index < mebibytes; index++) stream.write(chunk);
  await done;
  const seconds = (performance.now() - started) / 1000;
  const window = hostEnd.receiveWindow;
  relay.close();
  host.close();
  return { seconds, window };
};

process.stdout.write(`round trip ${oneWayMs * 2} ms, ${mebibytes} MiB one way\n`);
for (const [label, maxWindowBytes] of [
  ["window fixed at 256 KiB", 256 * 1024],
  ["window grows to 4 MiB  ", 4 * 1024 * 1024],
] as const) {
  const { seconds, window } = await run(maxWindowBytes);
  process.stdout.write(
    `${label}: ${seconds.toFixed(2)} s = ${(mebibytes / seconds).toFixed(1)} MiB/s, final window ${window / 1024} KiB\n`,
  );
}
process.exit(0);
