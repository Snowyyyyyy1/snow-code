// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- the relay byte path is plain Node sockets and timers by design.
import * as NodeStream from "node:stream";

import {
  VPS_RELAY_MUX_INITIAL_WINDOW_BYTES,
  VPS_RELAY_MUX_MAX_CREDIT_BYTES,
  VPS_RELAY_MUX_MAX_DATA_BYTES,
  VPS_RELAY_MUX_MAX_STREAMS,
  VPS_RELAY_MUX_PING_BYTES,
  VpsRelayMuxFrame,
  VpsRelayMuxReset,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  FrameDecoder,
  MuxProtocolError,
  encodeFrame,
  encodeUint32Frame,
  type MuxFrame,
} from "./relayMuxFrames.ts";

export type MuxRole = "relay" | "host";

/** `backlog`: more control frames wait to be written than a link that is being read ever holds. */
export type MuxCloseReason =
  | "peer-closed"
  | "dead"
  | "protocol-error"
  | "backlog"
  | "drained"
  | "closed";

export interface MuxLimits {
  readonly maxStreams: number;
  /** A stream's receive window grows toward this while its reader keeps up. */
  readonly maxWindowBytes: number;
  /** Sum of every stream's receive window on one link. Growth stops here. */
  readonly windowBudgetBytes: number;
  /** A PING goes out this often, and any frame from the peer counts as life. */
  readonly pingIntervalMs: number;
  /** The link closes after this long with no byte from the peer. */
  readonly deadAfterMs: number;
  /** A stream with no DATA either way this long is reset. Zero turns it off. */
  readonly streamIdleMs: number;
}

const DEFAULT_MUX_LIMITS: MuxLimits = {
  maxStreams: VPS_RELAY_MUX_MAX_STREAMS,
  maxWindowBytes: 4 * 1024 * 1024,
  windowBudgetBytes: 32 * 1024 * 1024,
  pingIntervalMs: 10_000,
  deadAfterMs: 30_000,
  streamIdleMs: 0,
};

export class MuxLinkClosedError extends Schema.TaggedError<MuxLinkClosedError>()(
  "MuxLinkClosedError",
  {},
) {
  override get message(): string {
    return "The relay link closed.";
  }
}

export class MuxResetError extends Schema.TaggedError<MuxResetError>()("MuxResetError", {
  resetCode: Schema.Number,
  byPeer: Schema.Boolean,
}) {
  override get message(): string {
    return `The relay stream was reset (${this.resetCode}${this.byPeer ? ", by the peer" : ""}).`;
  }
}

export class MuxRefusedError extends Schema.TaggedError<MuxRefusedError>()("MuxRefusedError", {
  reason: Schema.Literals(["closed", "draining", "full", "exhausted"]),
}) {
  override get message(): string {
    return `The relay link cannot open a stream (${this.reason}).`;
  }
}

const isMuxReset = Schema.is(MuxResetError);
const isMuxProtocolError = Schema.is(MuxProtocolError);

/** Receive window growth starts before the first PING has measured a round trip. */
const ASSUMED_RTT_MS = 100;
const STREAM_BUFFER_BYTES = 64 * 1024;
const PUMP_BYTES = 256 * 1024;
/**
 * A link holds about a thousand control frames at worst: a SYN, an RST and two WINDOW_UPDATEs per
 * stream. A count bounds memory better than bytes, because each frame also costs a JS object.
 */
export const MAX_CONTROL_QUEUE_FRAMES = 4096;
const MAX_STREAM_ID = 0x7fff_ffff;
const CLOSE_GRACE_MS = 2_000;

/** What a stream needs from the link it lives on. */
interface StreamHost {
  readonly limits: MuxLimits;
  readonly rtt: number;
  markReady(stream: MuxStream): void;
  sendControl(frame: Buffer): void;
  reserveWindow(bytes: number): boolean;
  streamDestroyed(stream: MuxStream, reset: number | undefined): void;
}

/** One client's byte stream over a link. Write and end it like a socket. Reads end at the peer's FIN. */
export class MuxStream extends NodeStream.Duplex {
  readonly streamId: number;
  readonly assignment: Buffer | undefined;
  lastActivity = performance.now();
  inReadyQueue = false;
  sendCredit = VPS_RELAY_MUX_INITIAL_WINDOW_BYTES;
  readonly #host: StreamHost;
  #pending: { chunk: Buffer; offset: number; done: (error?: Error | null) => void } | null = null;
  #finRequested: (() => void) | null = null;
  #finSent = false;
  #remoteFin = false;
  #remoteReset = false;
  #window = VPS_RELAY_MUX_INITIAL_WINDOW_BYTES;
  #outstanding = VPS_RELAY_MUX_INITIAL_WINDOW_BYTES;
  #unsent = 0;
  #held = 0;
  #lastUpdateAt = performance.now();

  constructor(host: StreamHost, streamId: number, assignment?: Buffer) {
    super({
      allowHalfOpen: true,
      readableHighWaterMark: STREAM_BUFFER_BYTES,
      writableHighWaterMark: STREAM_BUFFER_BYTES,
    });
    this.#host = host;
    this.streamId = streamId;
    this.assignment = assignment;
  }

  get receiveWindow(): number {
    return this.#window;
  }

  /** Ends both directions at once and tells the peer why. */
  reset(code: number = VpsRelayMuxReset.Cancelled): void {
    this.destroy(new MuxResetError({ resetCode: code, byPeer: false }));
  }

  override _read(): void {
    if (this.#held === 0) return;
    const held = this.#held;
    this.#held = 0;
    this.#credit(held);
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    if (chunk.length === 0) {
      done();
      return;
    }
    this.#pending = { chunk, offset: 0, done };
    this.#host.markReady(this);
  }

  override _final(done: () => void): void {
    this.#finRequested = done;
    this.#host.markReady(this);
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    this.#pending = null;
    this.#finRequested = null;
    const graceful = this.#finSent && this.#remoteFin;
    const reset =
      this.#remoteReset || graceful
        ? undefined
        : isMuxReset(error)
          ? error.resetCode
          : VpsRelayMuxReset.Cancelled;
    this.#host.streamDestroyed(this, reset);
    done(error);
  }

  get wantsFrame(): boolean {
    return (
      (this.#pending !== null && this.sendCredit > 0) ||
      (this.#finRequested !== null && this.#pending === null && !this.#finSent)
    );
  }

  /** Link only: the next DATA or FIN frame this stream may send now. */
  takeFrame(): Buffer | undefined {
    const pending = this.#pending;
    if (pending) {
      if (this.sendCredit === 0) return undefined;
      const length = Math.min(
        VPS_RELAY_MUX_MAX_DATA_BYTES,
        this.sendCredit,
        pending.chunk.length - pending.offset,
      );
      const frame = encodeFrame(
        VpsRelayMuxFrame.Data,
        this.streamId,
        pending.chunk.subarray(pending.offset, pending.offset + length),
      );
      pending.offset += length;
      this.sendCredit -= length;
      this.lastActivity = performance.now();
      if (pending.offset === pending.chunk.length) {
        this.#pending = null;
        process.nextTick(pending.done);
      }
      return frame;
    }
    const finished = this.#finRequested;
    if (finished && !this.#finSent) {
      this.#finSent = true;
      this.#finRequested = null;
      process.nextTick(finished);
      return encodeFrame(VpsRelayMuxFrame.Fin, this.streamId);
    }
    return undefined;
  }

  /** Link only. Returns the reset code when the peer broke the ordering or flow-control rules. */
  receiveData(payload: Buffer): number | undefined {
    if (this.#remoteFin) return VpsRelayMuxReset.Protocol;
    if (payload.length > this.#outstanding) return VpsRelayMuxReset.FlowControl;
    this.#outstanding -= payload.length;
    this.lastActivity = performance.now();
    if (this.push(payload)) this.#credit(payload.length);
    else this.#held += payload.length;
    return undefined;
  }

  receiveFin(): void {
    this.#remoteFin = true;
    this.push(null);
  }

  receiveReset(code: number): void {
    this.#remoteReset = true;
    this.destroy(new MuxResetError({ resetCode: code, byPeer: true }));
  }

  /** Link only. Returns false when the increment is zero or lifts the credit past its ceiling. */
  receiveCredit(increment: number): boolean {
    if (increment === 0 || this.sendCredit + increment > VPS_RELAY_MUX_MAX_CREDIT_BYTES) {
      return false;
    }
    this.sendCredit += increment;
    if (this.#pending) this.#host.markReady(this);
    return true;
  }

  linkClosed(): void {
    this.destroy(new MuxLinkClosedError());
  }

  /** The reader has taken `bytes`. Tell the sender once enough have gone, and widen the window if it is the limit. */
  #credit(bytes: number): void {
    this.#unsent += bytes;
    if (this.#unsent < this.#window / 2 || this.destroyed) return;
    let increment = this.#unsent;
    const now = performance.now();
    const { maxWindowBytes } = this.#host.limits;
    if (now - this.#lastUpdateAt < this.#host.rtt && this.#window < maxWindowBytes) {
      const grown = Math.min(this.#window * 2, maxWindowBytes);
      if (this.#host.reserveWindow(grown - this.#window)) {
        increment += grown - this.#window;
        this.#window = grown;
      }
    }
    this.#lastUpdateAt = now;
    this.#unsent = 0;
    this.#outstanding += increment;
    this.#host.sendControl(
      encodeUint32Frame(VpsRelayMuxFrame.WindowUpdate, this.streamId, increment),
    );
  }
}

export interface MuxSessionOptions {
  readonly socket: NodeStream.Duplex;
  readonly role: MuxRole;
  readonly limits?: Partial<MuxLimits> | undefined;
  /** Host: a stream the relay opened. Reset it, or wrap it in TLS, before the next tick ends. */
  readonly onStream?: (stream: MuxStream, assignment: Buffer) => void;
  readonly onHooksPending?: (count: number) => void;
  /** The peer will open no more streams here. */
  readonly onDrain?: () => void;
  readonly onClose: (reason: MuxCloseReason) => void;
  readonly onRtt?: (milliseconds: number) => void;
}

/** One multiplexed relay connection. It owns the socket from the `101` answer on. */
export class MuxSession implements StreamHost {
  readonly role: MuxRole;
  readonly limits: MuxLimits;
  readonly #socket: NodeStream.Duplex;
  readonly #options: MuxSessionOptions;
  readonly #decoder = new FrameDecoder();
  readonly #streams = new Map<number, MuxStream>();
  readonly #control: Array<Buffer> = [];
  readonly #ready: Array<MuxStream> = [];
  readonly #pings = new Map<number, number>();
  /** PING sequences a {@link probe} waits on, with what runs when the PONG arrives. */
  readonly #probes = new Map<number, () => void>();
  readonly #timer: ReturnType<typeof setInterval>;
  #nextStreamId = 1;
  #highestPeerStreamId = 0;
  #pingSequence = 0;
  #lastReceived = performance.now();
  #committedWindow = 0;
  #rtt: number | undefined;
  #pumpQueued = false;
  #blocked = false;
  #draining = false;
  #peerDraining = false;
  #finishing = false;
  #closed = false;

  constructor(options: MuxSessionOptions) {
    this.#options = options;
    this.role = options.role;
    this.limits = { ...DEFAULT_MUX_LIMITS, ...options.limits };
    this.#socket = options.socket;
    const socket = this.#socket;
    socket.on("data", (chunk: Buffer) => this.#receive(chunk));
    socket.on("drain", () => {
      this.#blocked = false;
      this.#schedulePump();
    });
    socket.on("error", () => {});
    const gone = () => this.#close(this.#finishing ? "drained" : "peer-closed");
    socket.once("end", gone);
    socket.once("close", gone);
    this.#timer = setInterval(() => this.#tick(), this.limits.pingIntervalMs);
    this.#timer.unref();
    this.#ping();
  }

  get closed(): boolean {
    return this.#closed;
  }

  get streamCount(): number {
    return this.#streams.size;
  }

  /** Smoothed round trip in milliseconds, or the planning value until a PING has been answered. */
  get rtt(): number {
    return this.#rtt ?? ASSUMED_RTT_MS;
  }

  get measuredRtt(): number | undefined {
    return this.#rtt;
  }

  /** `performance.now()` when the peer's last byte arrived. */
  get lastReceivedAt(): number {
    return this.#lastReceived;
  }

  /** The link will accept another stream. */
  get available(): boolean {
    return (
      !this.#closed &&
      !this.#draining &&
      !this.#peerDraining &&
      this.#streams.size < this.limits.maxStreams &&
      this.#nextStreamId <= MAX_STREAM_ID
    );
  }

  /** Relay only. Sends SYN at once; bytes written to the stream follow it. */
  openStream(assignment: Uint8Array): MuxStream {
    if (this.role !== "relay") throw new Error("Only the relay opens streams.");
    const refusal = this.#closed
      ? "closed"
      : this.#draining || this.#peerDraining
        ? "draining"
        : this.#streams.size >= this.limits.maxStreams
          ? "full"
          : this.#nextStreamId > MAX_STREAM_ID
            ? "exhausted"
            : undefined;
    if (refusal) throw new MuxRefusedError({ reason: refusal });
    const stream = this.#register(this.#nextStreamId++);
    this.sendControl(encodeFrame(VpsRelayMuxFrame.Syn, stream.streamId, assignment));
    return stream;
  }

  sendHooksPending(count: number): void {
    if (this.role === "relay" && !this.#closed && count > 0) {
      this.sendControl(encodeUint32Frame(VpsRelayMuxFrame.HooksPending, 0, count));
    }
  }

  /** Stops opening streams, tells the peer, and closes the link once the open streams end. */
  drain(): void {
    if (this.#closed || this.#draining) return;
    this.#draining = true;
    this.sendControl(encodeFrame(VpsRelayMuxFrame.Drain, 0));
    this.#finishIfDrained();
  }

  /**
   * Sends a PING now and reports whether its own PONG returned within `timeoutMs`. Bytes that
   * were in flight before the PING prove nothing about the path, so they do not count.
   */
  probe(timeoutMs: number, onResult: (answered: boolean) => void): void {
    if (this.#closed) return onResult(false);
    const sequence = this.#ping();
    const timer = setTimeout(() => {
      if (this.#probes.delete(sequence)) onResult(false);
    }, timeoutMs);
    timer.unref();
    this.#probes.set(sequence, () => {
      clearTimeout(timer);
      onResult(true);
    });
  }

  /** Drops the connection now. Every open stream fails with {@link MuxLinkClosedError}. */
  close(): void {
    this.#close("closed");
  }

  markReady(stream: MuxStream): void {
    if (!stream.inReadyQueue && stream.wantsFrame) {
      stream.inReadyQueue = true;
      this.#ready.push(stream);
    }
    this.#schedulePump();
  }

  sendControl(frame: Buffer): void {
    if (this.#closed) return;
    if (this.#control.length >= MAX_CONTROL_QUEUE_FRAMES) return this.#close("backlog");
    this.#control.push(frame);
    this.#schedulePump();
  }

  reserveWindow(bytes: number): boolean {
    if (this.#committedWindow + bytes > this.limits.windowBudgetBytes) return false;
    this.#committedWindow += bytes;
    return true;
  }

  streamDestroyed(stream: MuxStream, reset: number | undefined): void {
    if (this.#streams.get(stream.streamId) !== stream) return;
    this.#streams.delete(stream.streamId);
    this.#committedWindow -= stream.receiveWindow;
    if (reset !== undefined && !this.#closed) {
      this.sendControl(encodeUint32Frame(VpsRelayMuxFrame.Rst, stream.streamId, reset));
    }
    this.#finishIfDrained();
  }

  #register(streamId: number, assignment?: Buffer): MuxStream {
    const stream = new MuxStream(this, streamId, assignment);
    this.#streams.set(streamId, stream);
    this.#committedWindow += stream.receiveWindow;
    return stream;
  }

  #schedulePump(): void {
    if (this.#pumpQueued || this.#blocked || this.#closed) return;
    this.#pumpQueued = true;
    queueMicrotask(() => this.#pump());
  }

  /** Control frames first, then one frame per ready stream in turn, until the socket is full. */
  #pump(): void {
    this.#pumpQueued = false;
    const socket = this.#socket;
    if (this.#closed || socket.destroyed || !socket.writable) return;
    let written = 0;
    socket.cork();
    try {
      while (written < PUMP_BYTES) {
        let frame = this.#control.shift();
        if (!frame) {
          const stream = this.#ready.shift();
          if (!stream) break;
          stream.inReadyQueue = false;
          frame = stream.takeFrame();
          if (stream.wantsFrame) {
            stream.inReadyQueue = true;
            this.#ready.push(stream);
          }
          if (!frame) continue;
        }
        written += frame.length;
        if (!socket.write(frame)) {
          this.#blocked = true;
          break;
        }
      }
    } finally {
      socket.uncork();
    }
    if (!this.#blocked && (this.#control.length > 0 || this.#ready.length > 0)) {
      setImmediate(() => this.#schedulePump());
    }
  }

  #receive(chunk: Buffer): void {
    this.#lastReceived = performance.now();
    try {
      this.#decoder.push(chunk, (frame) => this.#dispatch(frame));
    } catch (error) {
      if (!isMuxProtocolError(error)) throw error;
      this.#close("protocol-error");
    }
  }

  #dispatch(frame: MuxFrame): void {
    if (this.#closed) return;
    const { type, streamId, payload } = frame;
    switch (type) {
      case VpsRelayMuxFrame.Ping:
        return this.sendControl(encodeFrame(VpsRelayMuxFrame.Pong, 0, payload));
      case VpsRelayMuxFrame.Pong:
        return this.#pong(payload);
      case VpsRelayMuxFrame.Drain:
        this.#peerDraining = true;
        this.#options.onDrain?.();
        return this.#finishIfDrained();
      case VpsRelayMuxFrame.HooksPending: {
        const count = payload.readUInt32BE(0);
        if (this.role !== "host" || count === 0)
          throw new MuxProtocolError({ message: "HOOKS_PENDING" });
        return this.#options.onHooksPending?.(count);
      }
      case VpsRelayMuxFrame.Syn:
        if (this.role !== "host") throw new MuxProtocolError({ message: "SYN toward the relay" });
        return this.#syn(streamId, payload);
      default:
        return this.#streamFrame(frame);
    }
  }

  #syn(streamId: number, assignment: Buffer): void {
    if (streamId <= this.#highestPeerStreamId)
      throw new MuxProtocolError({ message: "SYN ID went backward" });
    this.#highestPeerStreamId = streamId;
    const { onStream } = this.#options;
    if (
      !onStream ||
      this.#draining ||
      this.#closed ||
      this.#streams.size >= this.limits.maxStreams
    ) {
      return this.sendControl(
        encodeUint32Frame(VpsRelayMuxFrame.Rst, streamId, VpsRelayMuxReset.Refused),
      );
    }
    const stream = this.#register(streamId, assignment);
    try {
      onStream(stream, assignment);
    } catch {
      stream.reset(VpsRelayMuxReset.Refused);
    }
  }

  #streamFrame({ type, streamId, payload }: MuxFrame): void {
    const stream = this.#streams.get(streamId);
    if (!stream) {
      const highest = this.role === "relay" ? this.#nextStreamId - 1 : this.#highestPeerStreamId;
      if (streamId > highest)
        throw new MuxProtocolError({ message: "frame for a stream nobody opened" });
      return;
    }
    switch (type) {
      case VpsRelayMuxFrame.Data: {
        const violation = stream.receiveData(payload);
        if (violation !== undefined) stream.reset(violation);
        return;
      }
      case VpsRelayMuxFrame.Fin:
        return stream.receiveFin();
      case VpsRelayMuxFrame.Rst:
        return stream.receiveReset(payload.readUInt32BE(0));
      default:
        if (!stream.receiveCredit(payload.readUInt32BE(0))) {
          stream.reset(VpsRelayMuxReset.FlowControl);
        }
    }
  }

  #ping(): number {
    const sequence = ++this.#pingSequence;
    const payload = Buffer.alloc(VPS_RELAY_MUX_PING_BYTES);
    payload.writeUInt32BE(sequence, 4);
    this.#pings.set(sequence, performance.now());
    if (this.#pings.size > 8) this.#pings.delete(this.#pings.keys().next().value!);
    this.sendControl(encodeFrame(VpsRelayMuxFrame.Ping, 0, payload));
    return sequence;
  }

  #pong(payload: Buffer): void {
    const probe = this.#probes.get(payload.readUInt32BE(4));
    if (probe !== undefined) {
      this.#probes.delete(payload.readUInt32BE(4));
      probe();
    }
    const sentAt = this.#pings.get(payload.readUInt32BE(4));
    if (sentAt === undefined) return;
    this.#pings.delete(payload.readUInt32BE(4));
    const sample = performance.now() - sentAt;
    this.#rtt = this.#rtt === undefined ? sample : this.#rtt * 0.8 + sample * 0.2;
    this.#options.onRtt?.(sample);
  }

  #tick(): void {
    const now = performance.now();
    if (now - this.#lastReceived >= this.limits.deadAfterMs) return this.#close("dead");
    this.#ping();
    const { streamIdleMs } = this.limits;
    if (streamIdleMs === 0) return;
    for (const stream of this.#streams.values()) {
      if (now - stream.lastActivity >= streamIdleMs) stream.reset(VpsRelayMuxReset.IdleTimeout);
    }
  }

  #finishIfDrained(): void {
    if (this.#closed || this.#finishing || this.#streams.size > 0) return;
    if (!this.#draining && !this.#peerDraining) return;
    this.#finishing = true;
    for (const frame of this.#control.splice(0)) this.#socket.write(frame);
    this.#socket.end();
    setTimeout(() => this.#socket.destroy(), CLOSE_GRACE_MS).unref();
  }

  #close(reason: MuxCloseReason): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.destroy();
    this.#teardown(reason);
  }

  #teardown(reason: MuxCloseReason): void {
    this.#closed = true;
    clearInterval(this.#timer);
    this.#control.length = 0;
    this.#ready.length = 0;
    for (const stream of this.#streams.values()) stream.linkClosed();
    this.#streams.clear();
    this.#options.onClose(reason);
  }
}
