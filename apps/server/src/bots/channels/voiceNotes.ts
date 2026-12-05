import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import { decodeOggOpus } from "../../speech/oggOpus.ts";
import * as SpeechService from "../../speech/SpeechService.ts";

/** Marks a message the owner spoke rather than typed. */
export const VOICE_NOTE_PREFIX = "[voice note]";
export const MAX_VOICE_NOTE_SECONDS = SpeechService.MAX_SPEECH_DURATION_SECONDS;
export const VOICE_SETUP_NOTE =
  "Voice notes need transcription. In Snow Code, open Settings → Voice and download a local model or add an OpenAI or xAI key.";
export const VOICE_BUSY_NOTE =
  "Voice transcription is busy right now. Send the voice note again in a minute.";
export const VOICE_EMPTY_NOTE = "Nothing was heard in that voice note.";
const VOICE_FAILED_NOTE = "That voice note could not be transcribed. Try again, or type it.";
export const VOICE_TOO_LONG_NOTE = `That voice note is too long. This bot accepts up to ${MAX_VOICE_NOTE_SECONDS / 60} minutes.`;

// The local model runs one transcription at a time; the owner may be dictating in the app.
const BUSY_RETRY = Schedule.exponential("1 second");
const BUSY_RETRIES = 4;

/**
 * Where this server transcribes a voice note. The device-local Voice setting is out of the
 * server's reach, so audio stays on this machine whenever a local model is installed.
 */
type VoiceRoute =
  | { readonly kind: "local" }
  | { readonly kind: "cloud"; readonly provider: "openai" | "xai" };

type VoiceNoteResult = { readonly transcript: string } | { readonly note: string };

export const make = Effect.gen(function* () {
  const speech = yield* SpeechService.SpeechService;
  const cloud = yield* CloudSpeech.CloudSpeech;

  /** `null` when neither a local model nor an OpenAI or xAI key is set up. */
  const route: Effect.Effect<VoiceRoute | null> = Effect.gen(function* () {
    const status = yield* speech.status.pipe(Effect.orElseSucceed(() => null));
    if (status?.supported === true && status.state !== "missing-model") {
      return { kind: "local" } as const;
    }
    // OpenRouter needs a model the person picks per device, so it is not a route here.
    const keys = yield* cloud.configured.pipe(Effect.orElseSucceed(() => null));
    if (keys?.openai === true) return { kind: "cloud", provider: "openai" } as const;
    if (keys?.xai === true) return { kind: "cloud", provider: "xai" } as const;
    return null;
  });

  const transcribe = (voiceRoute: VoiceRoute, pcm: Uint8Array) =>
    voiceRoute.kind === "local"
      ? speech.transcribe(pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(
          Effect.retry({
            while: (error) => error._tag === "SpeechBusyError",
            schedule: BUSY_RETRY,
            times: BUSY_RETRIES,
          }),
        )
      : cloud.transcribe(voiceRoute.provider, pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS);

  /** Decodes and transcribes an Ogg Opus voice note; every failure becomes a note for the owner. */
  const hear = Effect.fn("VoiceNotes.hear")(
    function* (voiceRoute: VoiceRoute, ogg: Uint8Array) {
      const pcm = yield* decodeOggOpus(ogg);
      const text = pcm.byteLength === 0 ? "" : yield* transcribe(voiceRoute, pcm);
      return text.trim().length === 0
        ? ({ note: VOICE_EMPTY_NOTE } satisfies VoiceNoteResult)
        : ({ transcript: text.trim() } satisfies VoiceNoteResult);
    },
    (effect, voiceRoute) =>
      effect.pipe(
        Effect.catch((error): Effect.Effect<VoiceNoteResult> => {
          if (error._tag === "OggOpusError" && error.reason === "too-long") {
            return Effect.succeed({ note: VOICE_TOO_LONG_NOTE });
          }
          if (error._tag === "SpeechBusyError") return Effect.succeed({ note: VOICE_BUSY_NOTE });
          return Effect.logWarning("could not transcribe a voice note", {
            route: voiceRoute.kind,
            error,
          }).pipe(Effect.as({ note: VOICE_FAILED_NOTE }));
        }),
      ),
  );

  return { route, hear };
});
