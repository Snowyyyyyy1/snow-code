import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OpusDecoder } from "opus-decoder";

import { MAX_SPEECH_DURATION_SECONDS } from "./SpeechService.ts";

const OUTPUT_RATE = 16_000;
// Opus counts pre-skip at 48 kHz whatever the output rate.
const OPUS_RATE = 48_000;
const CAPTURE_PATTERN = 0x4f676753; // "OggS"
const PAGE_HEADER_BYTES = 27;
// About a second of 20 ms frames between yields, so a long note never holds the event loop.
const FRAMES_PER_YIELD = 50;

export class OggOpusError extends Schema.TaggedError<OggOpusError>()("OggOpusError", {
  reason: Schema.Literals(["invalid", "too-long"]),
}) {}
const isOggOpusError = Schema.is(OggOpusError);

/** The packets of the file's first logical stream, in order. */
function oggPackets(bytes: Uint8Array): ReadonlyArray<Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packets: Array<Uint8Array> = [];
  let pending: Array<Uint8Array> = [];
  let serial: number | undefined;
  let offset = 0;
  while (offset < bytes.byteLength) {
    if (
      offset + PAGE_HEADER_BYTES > bytes.byteLength ||
      view.getUint32(offset) !== CAPTURE_PATTERN
    ) {
      throw new OggOpusError({ reason: "invalid" });
    }
    const segments = bytes[offset + 26]!;
    const pageSerial = view.getUint32(offset + 14, true);
    serial ??= pageSerial;
    let cursor = offset + PAGE_HEADER_BYTES + segments;
    for (let index = 0; index < segments; index++) {
      const lacing = bytes[offset + PAGE_HEADER_BYTES + index]!;
      if (cursor + lacing > bytes.byteLength) throw new OggOpusError({ reason: "invalid" });
      if (pageSerial === serial) {
        pending.push(bytes.subarray(cursor, cursor + lacing));
        // A lacing value under 255 ends the packet; 255 continues it, across pages too.
        if (lacing < 255) {
          packets.push(pending.length === 1 ? pending[0]! : Buffer.concat(pending));
          pending = [];
        }
      }
      cursor += lacing;
    }
    offset = cursor;
  }
  return packets;
}

const parseHead = (packet: Uint8Array | undefined) => {
  if (
    packet === undefined ||
    packet.byteLength < 19 ||
    new TextDecoder().decode(packet.subarray(0, 8)) !== "OpusHead"
  ) {
    throw new OggOpusError({ reason: "invalid" });
  }
  const channels = packet[9]!;
  const mappingFamily = packet[18]!;
  // Family 0 is mono or stereo, which is all a voice note carries.
  if (mappingFamily !== 0 || channels < 1 || channels > 2) {
    throw new OggOpusError({ reason: "invalid" });
  }
  const preSkip = packet[10]! | (packet[11]! << 8);
  return { channels, preSkip: Math.round((preSkip * OUTPUT_RATE) / OPUS_RATE) };
};

/**
 * Decodes an Ogg Opus file, such as a Telegram voice note, to the 16 kHz mono Float32 PCM that
 * `SpeechService` and `CloudSpeech` take. Fails with `too-long` past the speech services' limit.
 */
export const decodeOggOpus = Effect.fn("decodeOggOpus")(function* (bytes: Uint8Array) {
  const { head, frames } = yield* Effect.try({
    try: () => {
      const packets = oggPackets(bytes);
      // The second packet is OpusTags.
      return { head: parseHead(packets[0]), frames: packets.slice(2) };
    },
    catch: (cause) => (isOggOpusError(cause) ? cause : new OggOpusError({ reason: "invalid" })),
  });
  const maxSamples = MAX_SPEECH_DURATION_SECONDS * OUTPUT_RATE;
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: async () => {
        const decoder = new OpusDecoder({
          sampleRate: OUTPUT_RATE,
          channels: head.channels,
          preSkip: head.preSkip,
        });
        await decoder.ready;
        return decoder;
      },
      catch: () => new OggOpusError({ reason: "invalid" }),
    }),
    (decoder) =>
      Effect.gen(function* () {
        const chunks: Array<Float32Array> = [];
        let length = 0;
        for (let index = 0; index < frames.length; index++) {
          if (index > 0 && index % FRAMES_PER_YIELD === 0) yield* Effect.yieldNow;
          const { channelData, samplesDecoded } = yield* Effect.try({
            try: () => decoder.decodeFrame(frames[index]!),
            catch: () => new OggOpusError({ reason: "invalid" }),
          });
          if (length + samplesDecoded > maxSamples) {
            return yield* new OggOpusError({ reason: "too-long" });
          }
          const mono = new Float32Array(samplesDecoded);
          for (let sample = 0; sample < samplesDecoded; sample++) {
            let sum = 0;
            for (const channel of channelData) sum += channel[sample]!;
            // The speech services reject samples outside [-1, 1]; a decoder can overshoot slightly.
            mono[sample] = Math.max(-1, Math.min(1, sum / channelData.length));
          }
          chunks.push(mono);
          length += samplesDecoded;
        }
        const pcm = new Float32Array(length);
        let at = 0;
        for (const chunk of chunks) {
          pcm.set(chunk, at);
          at += chunk.length;
        }
        return new Uint8Array(pcm.buffer);
      }),
    (decoder) => Effect.sync(() => decoder.free()),
  );
});
