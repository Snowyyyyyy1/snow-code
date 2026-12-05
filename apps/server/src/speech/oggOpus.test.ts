import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { decodeOggOpus, OggOpusError } from "./oggOpus.ts";
import { MAX_SPEECH_DURATION_SECONDS } from "./SpeechService.ts";

// One second of a 440 Hz sine, mono 48 kHz Opus at 16 kbps, as Telegram records voice notes.
const readFixture = Effect.gen(function* () {
  const path = yield* Path.Path;
  return yield* (yield* FileSystem.FileSystem).readFile(
    path.join(import.meta.dirname, "fixtures", "sine-440hz-1s.ogg"),
  );
});

/** The byte offset of each Ogg page. */
const pageOffsets = (bytes: Uint8Array) => {
  const offsets: Array<number> = [];
  for (let offset = 0; offset < bytes.length;) {
    offsets.push(offset);
    const segments = bytes[offset + 26]!;
    let size = 27 + segments;
    for (let index = 0; index < segments; index++) size += bytes[offset + 27 + index]!;
    offset += size;
  }
  return offsets;
};

describe("decodeOggOpus", () => {
  it.effect("decodes an Ogg Opus voice note to 16 kHz mono Float32 PCM", () =>
    Effect.gen(function* () {
      const pcm = new Float32Array((yield* decodeOggOpus(yield* readFixture)).buffer);
      // A second at 16 kHz, give or take Opus's final frame padding.
      assert.isAtLeast(pcm.length, 16_000);
      assert.isAtMost(pcm.length, 16_000 + 960);
      let crossings = 0;
      for (let index = 1; index < pcm.length; index++) {
        assert.isAtMost(Math.abs(pcm[index]!), 1);
        if (pcm[index - 1]! < 0 !== pcm[index]! < 0) crossings += 1;
      }
      // 440 Hz crosses zero 880 times a second; a wrong output rate shifts this several-fold.
      assert.approximately(crossings, 880, 40);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses audio longer than the speech services accept", () =>
    Effect.gen(function* () {
      const fixture = yield* readFixture;
      // The two header pages, then the one-second audio pages over and over.
      const audioStart = pageOffsets(fixture)[2]!;
      const header = fixture.subarray(0, audioStart);
      const audio = fixture.subarray(audioStart);
      const repeats = MAX_SPEECH_DURATION_SECONDS + 1;
      const long = new Uint8Array(header.length + audio.length * repeats);
      long.set(header);
      for (let index = 0; index < repeats; index++) {
        long.set(audio, header.length + index * audio.length);
      }
      const error = yield* Effect.flip(decodeOggOpus(long));
      assert.deepStrictEqual(error, new OggOpusError({ reason: "too-long" }));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects bytes that are not Ogg Opus", () =>
    Effect.gen(function* () {
      const notOgg = yield* Effect.flip(decodeOggOpus(new TextEncoder().encode("ID3 not ogg")));
      assert.equal(notOgg.reason, "invalid");
      const truncated = (yield* readFixture).subarray(0, 40);
      assert.equal((yield* Effect.flip(decodeOggOpus(truncated))).reason, "invalid");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
