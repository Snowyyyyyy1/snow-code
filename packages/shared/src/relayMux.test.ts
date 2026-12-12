// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- drives two ends of a mux link over in-memory duplex pairs.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";

import { VpsRelayMuxFrame, VpsRelayMuxReset } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  MAX_CONTROL_QUEUE_FRAMES,
  MuxLinkClosedError,
  MuxRefusedError,
  MuxResetError,
  MuxSession,
  type MuxCloseReason,
  type MuxLimits,
  type MuxStream,
} from "./relayMux.ts";
import {
  FrameDecoder,
  MuxProtocolError,
  encodeFrame,
  encodeUint32Frame,
} from "./relayMuxFrames.ts";

const ignore = () => {};

/** Resolves `when` once `check` holds. Fixtures call `notify` whenever the state `check` reads changes. */
class Watch {
  readonly #waiters = new Set<() => void>();
  readonly notify = () => {
    for (const run of this.#waiters) run();
  };

  when(check: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const run = () => {
        if (!check()) return;
        this.#waiters.delete(run);
        resolve();
      };
      this.#waiters.add(run);
      run();
    });
  }
}
const changes = new Watch();

/** Two connected byte pipes; each write reaches the other end after `oneWayMs`. */
const pipePair = (oneWayMs: number): [NodeStream.Duplex, NodeStream.Duplex] => {
  if (oneWayMs === 0) return NodeStream.duplexPair();
  const ends: Array<NodeStream.Duplex> = [];
  const make = (other: () => NodeStream.Duplex) =>
    new NodeStream.Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        setTimeout(() => other().push(chunk), oneWayMs);
        done();
      },
      final(done) {
        setTimeout(() => other().push(null), oneWayMs);
        done();
      },
    });
  ends.push(
    make(() => ends[1]!),
    make(() => ends[0]!),
  );
  return [ends[0]!, ends[1]!];
};

interface Link {
  readonly relay: MuxSession;
  readonly host: MuxSession;
  readonly relayCloses: Array<MuxCloseReason>;
  readonly hostCloses: Array<MuxCloseReason>;
  readonly arrived: Array<{ readonly stream: MuxStream; readonly assignment: string }>;
  readonly hostDrains: Array<true>;
  readonly hooks: Array<number>;
  /** Round trips the relay has measured. */
  readonly rtts: Array<number>;
  readonly nextArrival: () => Promise<{ readonly stream: MuxStream; readonly assignment: string }>;
}

const makeLink = (
  options: {
    readonly relay?: Partial<MuxLimits>;
    readonly host?: Partial<MuxLimits>;
    readonly oneWayMs?: number;
  } = {},
): Link => {
  const [relaySocket, hostSocket] = pipePair(options.oneWayMs ?? 0);
  const arrived: Link["arrived"] = [];
  const waiting: Array<(arrival: Link["arrived"][number]) => void> = [];
  const relayCloses: Array<MuxCloseReason> = [];
  const hostCloses: Array<MuxCloseReason> = [];
  const hostDrains: Array<true> = [];
  const hooks: Array<number> = [];
  const rtts: Array<number> = [];
  const host = new MuxSession({
    socket: hostSocket,
    role: "host",
    limits: options.host,
    onRtt: changes.notify,
    onStream: (stream, assignment) => {
      stream.on("error", ignore);
      stream.once("close", changes.notify);
      const arrival = { stream, assignment: assignment.toString("utf8") };
      const waiter = waiting.shift();
      if (waiter) waiter(arrival);
      else arrived.push(arrival);
    },
    onHooksPending: (count) => {
      hooks.push(count);
      changes.notify();
    },
    onDrain: () => {
      hostDrains.push(true);
      changes.notify();
    },
    onClose: (reason) => {
      hostCloses.push(reason);
      changes.notify();
    },
  });
  // After the session's own listener, so a waiter sees the bytes the session has taken in.
  hostSocket.on("data", changes.notify);
  const relay = new MuxSession({
    socket: relaySocket,
    role: "relay",
    limits: options.relay,
    onDrain: changes.notify,
    onRtt: (milliseconds) => {
      rtts.push(milliseconds);
      changes.notify();
    },
    onClose: (reason) => {
      relayCloses.push(reason);
      changes.notify();
    },
  });
  return {
    relay,
    host,
    relayCloses,
    hostCloses,
    arrived,
    hostDrains,
    hooks,
    rtts,
    nextArrival: () =>
      arrived.length > 0
        ? Promise.resolve(arrived.shift()!)
        : new Promise((resolve) => waiting.push(resolve)),
  };
};

const open = async (link: Link, assignment = "{}") => {
  const relayEnd = link.relay.openStream(Buffer.from(assignment));
  relayEnd.on("error", ignore);
  relayEnd.once("close", changes.notify);
  const { stream: hostEnd } = await link.nextArrival();
  return { relayEnd, hostEnd };
};

const collect = (stream: NodeStream.Readable) =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.once("end", () => resolve(Buffer.concat(chunks)));
    stream.once("error", reject);
  });

describe("frame codec", () => {
  const decodeAll = (bytes: Buffer, split: number) => {
    const decoder = new FrameDecoder();
    const types: Array<number> = [];
    for (let offset = 0; offset < bytes.length; offset += split) {
      decoder.push(bytes.subarray(offset, offset + split), (frame) => types.push(frame.type));
    }
    return types;
  };

  it("reads every frame type however the bytes are split", () => {
    const bytes = Buffer.concat([
      encodeFrame(VpsRelayMuxFrame.Syn, 1, Buffer.from("{}")),
      encodeFrame(VpsRelayMuxFrame.Data, 1, Buffer.from("hello")),
      encodeFrame(VpsRelayMuxFrame.Fin, 1),
      encodeUint32Frame(VpsRelayMuxFrame.Rst, 1, 2),
      encodeUint32Frame(VpsRelayMuxFrame.WindowUpdate, 1, 9),
      encodeFrame(VpsRelayMuxFrame.Ping, 0, Buffer.alloc(8)),
      encodeFrame(VpsRelayMuxFrame.Pong, 0, Buffer.alloc(8)),
      encodeFrame(VpsRelayMuxFrame.Drain, 0),
      encodeUint32Frame(VpsRelayMuxFrame.HooksPending, 0, 3),
    ]);
    const expected = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    for (const split of [1, 2, 7, 9, 10, 64, bytes.length]) {
      expect(decodeAll(bytes, split)).toEqual(expected);
    }
  });

  it("reads a maximal frame that arrives one byte at a time", () => {
    const frame = encodeFrame(VpsRelayMuxFrame.Data, 1, Buffer.alloc(16_375, 9));
    expect(decodeAll(Buffer.concat([frame, frame]), 1)).toEqual([2, 2]);
  });

  it("lays out the header as type, stream ID, length in network byte order", () => {
    expect([...encodeFrame(VpsRelayMuxFrame.Data, 0x01020304, Buffer.from([7, 8]))]).toEqual([
      2, 1, 2, 3, 4, 0, 0, 0, 2, 7, 8,
    ]);
  });

  it.each([
    ["an unknown type", Buffer.from([0, 0, 0, 0, 1, 0, 0, 0, 0])],
    ["type 10", Buffer.from([10, 0, 0, 0, 0, 0, 0, 0, 0])],
    ["empty DATA", encodeFrame(VpsRelayMuxFrame.Data, 1)],
    ["DATA on stream zero", encodeFrame(VpsRelayMuxFrame.Data, 0, Buffer.from("x"))],
    ["PING on a stream", encodeFrame(VpsRelayMuxFrame.Ping, 1, Buffer.alloc(8))],
    ["a short PING", encodeFrame(VpsRelayMuxFrame.Ping, 0, Buffer.alloc(7))],
    ["FIN with a payload", encodeFrame(VpsRelayMuxFrame.Fin, 1, Buffer.from("x"))],
    ["oversize DATA", encodeFrame(VpsRelayMuxFrame.Data, 1, Buffer.alloc(16_376))],
    ["oversize SYN", encodeFrame(VpsRelayMuxFrame.Syn, 1, Buffer.alloc(4_097))],
  ])("rejects %s", (_name, bytes) => {
    expect(() => new FrameDecoder().push(bytes, () => {})).toThrow(MuxProtocolError);
  });

  it("accepts the largest DATA and SYN payloads", () => {
    expect(
      decodeAll(
        Buffer.concat([
          encodeFrame(VpsRelayMuxFrame.Data, 1, Buffer.alloc(16_375)),
          encodeFrame(VpsRelayMuxFrame.Syn, 2, Buffer.alloc(4_096, 0x20)),
        ]),
        1_000,
      ),
    ).toEqual([2, 1]);
  });
});

describe("streams", () => {
  it("opens with the assignment, carries bytes both ways in order, and closes after both FINs", async () => {
    const link = makeLink();
    const relayEnd = link.relay.openStream(Buffer.from('{"streamId":"s1"}'));
    relayEnd.on("error", ignore);
    relayEnd.once("close", changes.notify);
    const { stream: hostEnd, assignment } = await link.nextArrival();
    expect(assignment).toBe('{"streamId":"s1"}');

    const payload = NodeCrypto.randomBytes(300_000);
    const received = collect(hostEnd);
    const echoed = collect(relayEnd);
    relayEnd.write(payload.subarray(0, 100_000));
    relayEnd.end(payload.subarray(100_000));
    expect((await received).equals(payload)).toBe(true);

    hostEnd.write("reply");
    hostEnd.end();
    expect((await echoed).toString()).toBe("reply");
    await changes.when(() => link.relay.streamCount === 0 && link.host.streamCount === 0);
    expect(link.relayCloses).toEqual([]);
  });

  it("keeps one direction open after the other sends FIN", async () => {
    const link = makeLink();
    const { relayEnd, hostEnd } = await open(link);
    const atHost = collect(hostEnd);
    relayEnd.end("done sending");
    expect((await atHost).toString()).toBe("done sending");
    expect(link.host.streamCount).toBe(1);
    const atRelay = collect(relayEnd);
    hostEnd.end("still talking");
    expect((await atRelay).toString()).toBe("still talking");
  });

  it("does not let a stalled stream hold back another", async () => {
    const link = makeLink();
    const slow = await open(link);
    const fast = await open(link);
    slow.hostEnd.pause();
    const stalledWrites = NodeEvents.EventEmitter.once(slow.relayEnd, "drain");
    const flood = Buffer.alloc(64 * 1024, 1);
    for (let index = 0; index < 40; index++) slow.relayEnd.write(flood);

    const payload = NodeCrypto.randomBytes(1 << 20);
    const arrived = collect(fast.hostEnd);
    fast.relayEnd.end(payload);
    expect((await arrived).equals(payload)).toBe(true);
    expect(slow.relayEnd.writableLength).toBeGreaterThan(0);
    expect(slow.relayEnd.writableNeedDrain).toBe(true);

    slow.hostEnd.resume();
    await stalledWrites;
  });

  it("bounds what a reader that never reads can make the other end send", async () => {
    const link = makeLink();
    const { relayEnd, hostEnd } = await open(link);
    hostEnd.pause();
    const chunk = Buffer.alloc(16 * 1024, 3);
    for (let index = 0; index < 400; index++) relayEnd.write(chunk);
    // The sender stops once the whole 256 KiB of credit is in the reader's buffer.
    await changes.when(() => hostEnd.readableLength >= 256 * 1024);
    expect(hostEnd.readableLength).toBeLessThanOrEqual(256 * 1024 + 64 * 1024);
    expect(relayEnd.writableLength).toBeGreaterThan(0);
    const drained = NodeEvents.EventEmitter.once(relayEnd, "drain");
    hostEnd.resume();
    await drained;
    expect(relayEnd.destroyed).toBe(false);
  });

  it("delivers 256 concurrent streams intact and refuses the 257th", async () => {
    const link = makeLink();
    const ends = await Promise.all(Array.from({ length: 256 }, () => open(link)));
    expect(() => link.relay.openStream(Buffer.from("{}"))).toThrow(MuxRefusedError);
    const results = ends.map(async ({ relayEnd, hostEnd }, index) => {
      const message = Buffer.alloc(20_000 + index, index);
      const atHost = collect(hostEnd);
      const atRelay = collect(relayEnd);
      relayEnd.end(message);
      hostEnd.end(Buffer.concat([message, Buffer.from("!")]));
      return (await atHost).equals(message) && (await atRelay).length === message.length + 1;
    });
    expect((await Promise.all(results)).every(Boolean)).toBe(true);
    await changes.when(() => link.relay.streamCount === 0);
    expect(link.relay.available).toBe(true);
  });

  it("refuses a SYN beyond the host's own stream limit with RST refused", async () => {
    const link = makeLink({ host: { maxStreams: 1 } });
    await open(link);
    const extra = link.relay.openStream(Buffer.from("{}"));
    const failure = await new Promise<Error>((resolve) => extra.once("error", resolve));
    expect(failure).toBeInstanceOf(MuxResetError);
    expect((failure as MuxResetError).resetCode).toBe(VpsRelayMuxReset.Refused);
    expect(link.relayCloses).toEqual([]);
  });

  it("resets the peer's end when one end destroys its stream", async () => {
    const link = makeLink();
    const { relayEnd, hostEnd } = await open(link);
    const failure = new Promise<Error>((resolve) => hostEnd.once("error", resolve));
    relayEnd.destroy();
    const error = await failure;
    expect(error).toBeInstanceOf(MuxResetError);
    expect((error as MuxResetError).resetCode).toBe(VpsRelayMuxReset.Cancelled);
    await changes.when(() => link.host.streamCount === 0 && link.relay.streamCount === 0);
  });

  it("carries a chosen reset code to the peer", async () => {
    const link = makeLink();
    const { relayEnd, hostEnd } = await open(link);
    const failure = new Promise<Error>((resolve) => relayEnd.once("error", resolve));
    hostEnd.reset(VpsRelayMuxReset.Refused);
    expect(((await failure) as MuxResetError).resetCode).toBe(VpsRelayMuxReset.Refused);
  });

  it("resets a stream that stays silent past the idle limit and leaves the others", async () => {
    const link = makeLink({ relay: { streamIdleMs: 60, pingIntervalMs: 20, deadAfterMs: 5_000 } });
    const quiet = await open(link);
    const busy = await open(link);
    const failure = new Promise<Error>((resolve) => quiet.relayEnd.once("error", resolve));
    const keepAlive = setInterval(() => busy.relayEnd.write("x"), 20);
    busy.hostEnd.resume();
    const error = await failure;
    clearInterval(keepAlive);
    expect((error as MuxResetError).resetCode).toBe(VpsRelayMuxReset.IdleTimeout);
    expect(busy.relayEnd.destroyed).toBe(false);
  });
});

describe("flow control rules", () => {
  /** A raw peer that speaks frames by hand, to break rules a MuxSession never would. */
  const rawHost = () => {
    const [relaySocket, hostSocket] = NodeStream.duplexPair();
    const closes: Array<MuxCloseReason> = [];
    const relay = new MuxSession({
      socket: relaySocket,
      role: "relay",
      onClose: (reason) => {
        closes.push(reason);
        changes.notify();
      },
    });
    const frames: Array<{ type: number; streamId: number; payload: Buffer }> = [];
    const decoder = new FrameDecoder();
    hostSocket.on("data", (chunk: Buffer) => {
      decoder.push(chunk, (frame) => frames.push(frame));
      changes.notify();
    });
    hostSocket.on("error", ignore);
    return { relay, closes, frames, hostSocket };
  };

  it("keeps a small payload from pinning the read chunk it arrived in", async () => {
    const { relay, frames, hostSocket } = rawHost();
    const kept = relay.openStream(Buffer.from("{}"));
    kept.on("error", ignore);
    relay.openStream(Buffer.from("{}")).destroy();
    const arrivals = 100;
    for (let index = 0; index < arrivals; index++) {
      // One chunk: 1 byte for the stream that keeps it, a full DATA frame for the closed one.
      hostSocket.write(
        Buffer.concat([
          encodeFrame(VpsRelayMuxFrame.Data, 1, Buffer.alloc(1, 7)),
          encodeFrame(VpsRelayMuxFrame.Data, 2, Buffer.alloc(16_375)),
        ]),
      );
    }
    hostSocket.write(encodeFrame(VpsRelayMuxFrame.Ping, 0, Buffer.alloc(8)));
    await changes.when(() => frames.some((frame) => frame.type === VpsRelayMuxFrame.Pong));
    expect(kept.readableLength).toBe(arrivals);
    const backing = new Set<ArrayBufferLike>();
    for (let index = 0; index < arrivals; index++) backing.add(kept.read(1).buffer);
    const pinned = [...backing].reduce((sum, buffer) => sum + buffer.byteLength, 0);
    expect(pinned).toBeLessThan(arrivals * 1024);
  });

  it("resets a stream that gets DATA beyond its credit and keeps the link", async () => {
    const { relay, closes, frames, hostSocket } = rawHost();
    const stream = relay.openStream(Buffer.from("{}"));
    stream.on("error", ignore);
    stream.resume();
    for (let index = 0; index < 17; index++) {
      hostSocket.write(encodeFrame(VpsRelayMuxFrame.Data, 1, Buffer.alloc(16_375)));
    }
    await changes.when(() => frames.some((frame) => frame.type === VpsRelayMuxFrame.Rst));
    const reset = frames.find((frame) => frame.type === VpsRelayMuxFrame.Rst)!;
    expect(reset.payload.readUInt32BE(0)).toBe(VpsRelayMuxReset.FlowControl);
    expect(closes).toEqual([]);
  });

  it("resets a stream that sends DATA after its FIN", async () => {
    const { relay, frames, hostSocket } = rawHost();
    const stream = relay.openStream(Buffer.from("{}"));
    stream.on("error", ignore);
    stream.resume();
    hostSocket.write(encodeFrame(VpsRelayMuxFrame.Fin, 1));
    hostSocket.write(encodeFrame(VpsRelayMuxFrame.Data, 1, Buffer.from("late")));
    await changes.when(() => frames.some((frame) => frame.type === VpsRelayMuxFrame.Rst));
    expect(
      frames.find((frame) => frame.type === VpsRelayMuxFrame.Rst)!.payload.readUInt32BE(0),
    ).toBe(VpsRelayMuxReset.Protocol);
  });

  it("resets a stream whose credit would pass the ceiling, or grows by zero", async () => {
    const { relay, frames, hostSocket } = rawHost();
    const stream = relay.openStream(Buffer.from("{}"));
    stream.on("error", ignore);
    hostSocket.write(encodeUint32Frame(VpsRelayMuxFrame.WindowUpdate, 1, 0x7fff_ffff));
    await changes.when(() => frames.some((frame) => frame.type === VpsRelayMuxFrame.Rst));
    expect(
      frames.find((frame) => frame.type === VpsRelayMuxFrame.Rst)!.payload.readUInt32BE(0),
    ).toBe(VpsRelayMuxReset.FlowControl);
  });

  it("ignores a frame for a stream that already closed", async () => {
    const { relay, closes, frames, hostSocket } = rawHost();
    const stream = relay.openStream(Buffer.from("{}"));
    stream.on("error", ignore);
    stream.destroy();
    hostSocket.write(encodeFrame(VpsRelayMuxFrame.Data, 1, Buffer.from("in flight")));
    hostSocket.write(encodeUint32Frame(VpsRelayMuxFrame.WindowUpdate, 1, 5));
    // The PONG proves the relay has read both frames above.
    hostSocket.write(encodeFrame(VpsRelayMuxFrame.Ping, 0, Buffer.alloc(8)));
    await changes.when(() => frames.some((frame) => frame.type === VpsRelayMuxFrame.Pong));
    expect(closes).toEqual([]);
  });

  it.each([
    [
      "a frame for a stream nobody opened",
      () => encodeFrame(VpsRelayMuxFrame.Data, 9, Buffer.from("x")),
    ],
    ["a SYN sent to the relay", () => encodeFrame(VpsRelayMuxFrame.Syn, 2, Buffer.from("{}"))],
    [
      "HOOKS_PENDING sent to the relay",
      () => encodeUint32Frame(VpsRelayMuxFrame.HooksPending, 0, 1),
    ],
    ["an unknown frame type", () => Buffer.from([42, 0, 0, 0, 0, 0, 0, 0, 0])],
  ])("closes the link on %s", async (_name, frame) => {
    const { closes, hostSocket } = rawHost();
    hostSocket.write(frame());
    await changes.when(() => closes.length === 1);
    expect(closes).toEqual(["protocol-error"]);
  });

  it("closes the link on a SYN whose ID does not increase", async () => {
    const link = makeLink();
    const [relaySocket, hostSocket] = NodeStream.duplexPair();
    const closes: Array<MuxCloseReason> = [];
    const host = new MuxSession({
      socket: hostSocket,
      role: "host",
      onStream: (stream) => stream.on("error", ignore),
      onClose: (reason) => {
        closes.push(reason);
        changes.notify();
      },
    });
    relaySocket.write(encodeFrame(VpsRelayMuxFrame.Syn, 5, Buffer.from("{}")));
    relaySocket.write(encodeFrame(VpsRelayMuxFrame.Syn, 5, Buffer.from("{}")));
    await changes.when(() => closes.length === 1);
    expect(closes).toEqual(["protocol-error"]);
    expect(host.closed).toBe(true);
    expect(link.relayCloses).toEqual([]);
  });

  it("widens a stream's window while its reader keeps up on a slow path", async () => {
    const link = makeLink({ oneWayMs: 15 });
    await changes.when(() => link.host.measuredRtt !== undefined);
    const { relayEnd, hostEnd } = await open(link);
    const received = collect(hostEnd);
    const payload = NodeCrypto.randomBytes(6 << 20);
    relayEnd.end(payload);
    expect((await received).equals(payload)).toBe(true);
    expect(hostEnd.receiveWindow).toBeGreaterThan(256 * 1024);
  });

  it("keeps every window inside the link's budget", async () => {
    const link = makeLink({ oneWayMs: 15, host: { windowBudgetBytes: 512 * 1024 } });
    await changes.when(() => link.host.measuredRtt !== undefined);
    const { relayEnd, hostEnd } = await open(link);
    const received = collect(hostEnd);
    relayEnd.end(NodeCrypto.randomBytes(3 << 20));
    await received;
    expect(hostEnd.receiveWindow).toBeLessThanOrEqual(512 * 1024);
  });
});

describe("link life", () => {
  it("times the round trip with PING and PONG", async () => {
    const link = makeLink({ oneWayMs: 10 });
    await changes.when(() => link.relay.measuredRtt !== undefined);
    expect(link.relay.measuredRtt!).toBeGreaterThanOrEqual(18);
  });

  describe("control queue limit", () => {
    /** A relay session whose peer has taken its first PING, so the control queue starts empty. */
    const emptyQueue = async () => {
      const [relaySocket, peerSocket] = NodeStream.duplexPair();
      const closes: Array<MuxCloseReason> = [];
      const relay = new MuxSession({
        socket: relaySocket,
        role: "relay",
        onClose: (reason) => {
          closes.push(reason);
          changes.notify();
        },
      });
      await NodeEvents.EventEmitter.once(peerSocket, "data");
      return { relay, closes, peerSocket };
    };
    const pings = (count: number) =>
      Buffer.concat(
        Array.from({ length: count }, () => encodeFrame(VpsRelayMuxFrame.Ping, 0, Buffer.alloc(8))),
      );

    it("answers PINGs up to the limit in one read", async () => {
      const { closes, peerSocket } = await emptyQueue();
      let pongs = 0;
      const decoder = new FrameDecoder();
      peerSocket.on("data", (chunk: Buffer) => {
        decoder.push(chunk, (frame) => {
          if (frame.type === VpsRelayMuxFrame.Pong) pongs++;
        });
        changes.notify();
      });
      peerSocket.write(pings(MAX_CONTROL_QUEUE_FRAMES));
      await changes.when(() => pongs === MAX_CONTROL_QUEUE_FRAMES);
      expect(closes).toEqual([]);
    });

    it("closes the link, as backlog, on one PING past the limit from a peer that reads nothing", async () => {
      const { relay, closes, peerSocket } = await emptyQueue();
      peerSocket.write(pings(MAX_CONTROL_QUEUE_FRAMES + 1));
      await changes.when(() => closes.length === 1);
      expect([relay.closed, closes]).toEqual([true, ["backlog"]]);
    });
  });

  it("closes a link whose peer goes silent, and fails its streams", async () => {
    const [relaySocket, hostSocket] = NodeStream.duplexPair();
    hostSocket.on("data", () => {});
    const closes: Array<MuxCloseReason> = [];
    const relay = new MuxSession({
      socket: relaySocket,
      role: "relay",
      limits: { pingIntervalMs: 20, deadAfterMs: 80 },
      onClose: (reason) => closes.push(reason),
    });
    const stream = relay.openStream(Buffer.from("{}"));
    const failure = new Promise<Error>((resolve) => stream.once("error", resolve));
    expect(await failure).toBeInstanceOf(MuxLinkClosedError);
    expect(closes).toEqual(["dead"]);
  });

  it("stays up while the peer answers", async () => {
    const link = makeLink({
      relay: { pingIntervalMs: 15, deadAfterMs: 60 },
      host: { pingIntervalMs: 15, deadAfterMs: 60 },
    });
    // Eight answered pings span more than three dead-after periods.
    await changes.when(() => link.rtts.length >= 8);
    expect([link.relayCloses, link.hostCloses]).toEqual([[], []]);
  });

  it("resets every stream on both ends when the connection drops", async () => {
    const link = makeLink();
    const ends = await Promise.all([open(link), open(link), open(link)]);
    const failures = ends.flatMap(({ relayEnd, hostEnd }) =>
      [relayEnd, hostEnd].map((end) => new Promise<Error>((resolve) => end.once("error", resolve))),
    );
    link.relay.close();
    for (const error of await Promise.all(failures)) {
      expect(error).toBeInstanceOf(MuxLinkClosedError);
    }
    await changes.when(() => link.hostCloses.length === 1);
    expect(link.relayCloses).toEqual(["closed"]);
    expect(link.hostCloses).toEqual(["peer-closed"]);
    expect(() => link.relay.openStream(Buffer.from("{}"))).toThrow(MuxRefusedError);
  });

  it("drains: finishes open streams, refuses new ones, then closes the link", async () => {
    const link = makeLink();
    const { relayEnd, hostEnd } = await open(link);
    link.relay.drain();
    await changes.when(() => link.hostDrains.length === 1);
    expect(() => link.relay.openStream(Buffer.from("{}"))).toThrow(MuxRefusedError);
    expect(link.host.available).toBe(false);

    const atHost = collect(hostEnd);
    const atRelay = collect(relayEnd);
    relayEnd.end("last words");
    expect((await atHost).toString()).toBe("last words");
    hostEnd.end("goodbye");
    expect((await atRelay).toString()).toBe("goodbye");
    await changes.when(() => link.relayCloses.length === 1 && link.hostCloses.length === 1);
    expect(link.relayCloses).toEqual(["drained"]);
    expect(link.hostCloses).toEqual(["drained"]);
  });

  it("closes an idle link at once when it drains", async () => {
    const link = makeLink();
    link.host.drain();
    await changes.when(() => link.relayCloses.length === 1 && link.hostCloses.length === 1);
    expect(link.hostCloses).toEqual(["drained"]);
  });

  it("stops the relay from using a link whose host drains", async () => {
    const link = makeLink();
    const { relayEnd, hostEnd } = await open(link);
    link.host.drain();
    await changes.when(() => !link.relay.available);
    expect(() => link.relay.openStream(Buffer.from("{}"))).toThrow(MuxRefusedError);
    relayEnd.destroy();
    hostEnd.destroy();
  });

  it("tells a host about held webhooks", async () => {
    const link = makeLink();
    link.relay.sendHooksPending(3);
    await changes.when(() => link.hooks.length === 1);
    expect(link.hooks).toEqual([3]);
  });

  it("refuses to open streams from the host", () => {
    const link = makeLink();
    expect(() => link.host.openStream(Buffer.from("{}"))).toThrow();
  });
});

describe("probe", () => {
  const probe = (session: MuxSession, timeoutMs: number) =>
    new Promise<boolean>((resolve) => session.probe(timeoutMs, resolve));

  /** A host session whose peer reads everything and answers only what the test writes. */
  const silentPeer = () => {
    const [hostSocket, peer] = NodeStream.duplexPair();
    peer.on("data", ignore);
    const host = new MuxSession({ socket: hostSocket, role: "host", onClose: ignore });
    return { host, peer };
  };

  it("reports an answered PING", async () => {
    const link = makeLink();
    expect(await probe(link.host, 1_000)).toBe(true);
    link.host.close();
  });

  it("reports silence once the timeout passes", async () => {
    const { host } = silentPeer();
    expect(await probe(host, 30)).toBe(false);
    host.close();
  });

  it("does not count the PONG of an earlier PING", async () => {
    const { host, peer } = silentPeer();
    const answered = probe(host, 50);
    // The session sent PING 1 when it started; its PONG was still in flight.
    const earlier = Buffer.alloc(8);
    earlier.writeUInt32BE(1, 4);
    peer.write(encodeFrame(VpsRelayMuxFrame.Pong, 0, earlier));
    expect(await answered).toBe(false);
    host.close();
  });
});
