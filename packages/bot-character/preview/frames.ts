import { Character, type CharacterLook, type CharacterState } from "../src/character.ts";
import { sceneToSvg } from "../src/scene.ts";
import { GLYPH_TIMING, loopStartOf, STATES } from "../src/states.ts";

export type Moment = "start" | "mid" | "end";

const STEP = 1 / 60;

/** Where a state goes when it ends, for its closing frame. */
const NEXT: Partial<Record<CharacterState, CharacterState>> = {
  idle: "arrived",
  arrived: "thinking",
};

/**
 * A state's opening, middle and closing frames, deterministically: entered from rest, the middle
 * of its loop (a glyph state's glyph fully formed), and 0.2 s into the next state.
 */
export function stateMoments(state: CharacterState): Record<Moment, number> {
  const spec = STATES[state];
  const { form, hold, firstAfter } = GLYPH_TIMING;
  const mid = spec.glyph
    ? loopStartOf(spec) + firstAfter + form + hold / 2
    : Math.max(1.2, loopStartOf(spec) + 1.6);
  return { start: 0.22, mid, end: mid + 0.2 };
}

export function sampleFrames(
  state: CharacterState,
  look: CharacterLook,
  size: number,
  seed = "capture",
): Record<Moment, string> {
  const character = new Character({ look, size, seed });
  character.setState(state);
  const moments = stateMoments(state);
  const frames: Partial<Record<Moment, string>> = {};
  let t = 0;
  const advance = (to: number) => {
    while (t < to - 1e-9) {
      character.step(STEP);
      t += STEP;
    }
  };
  advance(moments.start);
  frames.start = sceneToSvg(character.scene(`${state}-s-${size}`), size);
  advance(moments.mid);
  frames.mid = sceneToSvg(character.scene(`${state}-m-${size}`), size);
  character.setState(NEXT[state] ?? "idle");
  advance(moments.end);
  frames.end = sceneToSvg(character.scene(`${state}-e-${size}`), size);
  return frames as Record<Moment, string>;
}
