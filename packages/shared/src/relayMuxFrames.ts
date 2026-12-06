/**
 * Frame codec for `snow-relay-mux/1`. Both ends of a relay link share it, so the byte layout lives
 * in one place. `infra/vps-relay/README.md` specifies the protocol; this file only parses and builds.
 */
import * as Schema from "effect/Schema";

import {
  VPS_RELAY_MUX_HEADER_BYTES,
  VPS_RELAY_MUX_MAX_ASSIGNMENT_BYTES,
  VPS_RELAY_MUX_MAX_DATA_BYTES,
  VPS_RELAY_MUX_PING_BYTES,
  VpsRelayMuxFrame,
  type VpsRelayMuxFrameType,
} from "@t3tools/contracts";

export class MuxProtocolError extends Schema.TaggedError<MuxProtocolError>()("MuxProtocolError", {
  message: Schema.String,
}) {}

export interface MuxFrame {
  readonly type: VpsRelayMuxFrameType;
  readonly streamId: number;
  readonly payload: Buffer;
}

/** Payload length bounds per frame type, and whether the frame belongs to a stream. */
const SHAPES: Readonly<
  Record<
    VpsRelayMuxFrameType,
    { readonly min: number; readonly max: number; readonly stream: boolean }
  >
> = {
  [VpsRelayMuxFrame.Syn]: { min: 2, max: VPS_RELAY_MUX_MAX_ASSIGNMENT_BYTES, stream: true },
  [VpsRelayMuxFrame.Data]: { min: 1, max: VPS_RELAY_MUX_MAX_DATA_BYTES, stream: true },
  [VpsRelayMuxFrame.Fin]: { min: 0, max: 0, stream: true },
  [VpsRelayMuxFrame.Rst]: { min: 4, max: 4, stream: true },
  [VpsRelayMuxFrame.WindowUpdate]: { min: 4, max: 4, stream: true },
  [VpsRelayMuxFrame.Ping]: {
    min: VPS_RELAY_MUX_PING_BYTES,
    max: VPS_RELAY_MUX_PING_BYTES,
    stream: false,
  },
  [VpsRelayMuxFrame.Pong]: {
    min: VPS_RELAY_MUX_PING_BYTES,
    max: VPS_RELAY_MUX_PING_BYTES,
    stream: false,
  },
  [VpsRelayMuxFrame.Drain]: { min: 0, max: 0, stream: false },
  [VpsRelayMuxFrame.HooksPending]: { min: 4, max: 4, stream: false },
};

const shapeOf = (type: number) =>
  Object.hasOwn(SHAPES, type) ? SHAPES[type as VpsRelayMuxFrameType] : undefined;

export const encodeFrame = (
  type: VpsRelayMuxFrameType,
  streamId: number,
  payload?: Uint8Array,
): Buffer => {
  const length = payload?.length ?? 0;
  const frame = Buffer.allocUnsafe(VPS_RELAY_MUX_HEADER_BYTES + length);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(streamId, 1);
  frame.writeUInt32BE(length, 5);
  if (payload) frame.set(payload, VPS_RELAY_MUX_HEADER_BYTES);
  return frame;
};

export const encodeUint32Frame = (
  type: VpsRelayMuxFrameType,
  streamId: number,
  value: number,
): Buffer => {
  const frame = Buffer.allocUnsafe(VPS_RELAY_MUX_HEADER_BYTES + 4);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(streamId, 1);
  frame.writeUInt32BE(4, 5);
  frame.writeUInt32BE(value, VPS_RELAY_MUX_HEADER_BYTES);
  return frame;
};

/**
 * A payload a stream keeps must not pin the read chunk it arrived in. Pooled copies would pin the
 * shared pool slab instead, so a copy gets a backing store of its own.
 */
const detach = (payload: Buffer): Buffer => {
  if (payload.length * 2 >= payload.buffer.byteLength) return payload;
  const own = Buffer.allocUnsafeSlow(payload.length);
  payload.copy(own);
  return own;
};

/**
 * Splits a byte stream into frames. A header that no frame can have throws, and the caller closes
 * the connection: nothing after it can be framed.
 */
export class FrameDecoder {
  /** The tail of a frame that has not fully arrived, in the chunks it came in. */
  #held: Array<Buffer> = [];
  #heldBytes = 0;
  /** `#held` holds nothing readable until it reaches this size. */
  #needed = VPS_RELAY_MUX_HEADER_BYTES;

  push(chunk: Buffer, onFrame: (frame: MuxFrame) => void): void {
    let bytes = chunk;
    if (this.#heldBytes > 0) {
      this.#held.push(chunk);
      this.#heldBytes += chunk.length;
      if (this.#heldBytes < this.#needed) return;
      bytes = Buffer.concat(this.#held, this.#heldBytes);
      this.#held = [];
      this.#heldBytes = 0;
    }
    let offset = 0;
    let needed = VPS_RELAY_MUX_HEADER_BYTES;
    while (bytes.length - offset >= VPS_RELAY_MUX_HEADER_BYTES) {
      const type = bytes.readUInt8(offset);
      const streamId = bytes.readUInt32BE(offset + 1);
      const length = bytes.readUInt32BE(offset + 5);
      const shape = shapeOf(type);
      if (!shape) throw new MuxProtocolError({ message: `unknown frame type ${type}` });
      if (length < shape.min || length > shape.max) {
        throw new MuxProtocolError({ message: `frame type ${type} cannot carry ${length} bytes` });
      }
      if (shape.stream !== (streamId !== 0)) {
        throw new MuxProtocolError({
          message: `frame type ${type} cannot use stream ID ${streamId}`,
        });
      }
      const end = offset + VPS_RELAY_MUX_HEADER_BYTES + length;
      if (bytes.length < end) {
        needed = end - offset;
        break;
      }
      const payload = bytes.subarray(offset + VPS_RELAY_MUX_HEADER_BYTES, end);
      offset = end;
      onFrame({
        type: type as VpsRelayMuxFrameType,
        streamId,
        payload:
          type === VpsRelayMuxFrame.Data || type === VpsRelayMuxFrame.Syn
            ? detach(payload)
            : payload,
      });
    }
    if (offset < bytes.length) {
      this.#held = [Buffer.from(bytes.subarray(offset))];
      this.#heldBytes = bytes.length - offset;
      this.#needed = needed;
    }
  }
}
