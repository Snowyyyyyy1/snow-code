// oxlint-disable effecttsgo/global-date -- The animation clock runs in React Native frame callbacks outside any Effect runtime.
import type { AttentionTarget, AttentionTimings } from "./attention.ts";
import { COLORS, SHAPES } from "./catalog.ts";
import { Character, STILL_BELOW_PX } from "./character.ts";
import { sceneToSvg } from "./scene.ts";
import type { CharacterEvent, CharacterFrame } from "./types.ts";

/** The mobile contract: the host steps the player on animation frames and draws the markup. */
export interface CharacterPlayer {
  update(frame: CharacterFrame): void;
  /** Advances `seconds`; returns the new frame as SVG markup, or null when nothing moved. */
  step(seconds: number): string | null;
  /** The current frame as SVG markup. */
  still(): string;
  /** False once the character rests; stop stepping until the next update, fidget or report. */
  readonly playing: boolean;
  /** Starts a blink or a glance while the character rests; true when it now needs stepping. */
  fidget(): boolean;
  react(event: CharacterEvent): void;
  /** Touches and the keyboard stand in for the pointer; `point` is in the same space as `setOrigin`. */
  attend(target: AttentionTarget): void;
  presence(present: boolean): void;
  /** The character's centre on screen, in points. */
  setOrigin(x: number, y: number): void;
}

export interface PlayerOptions {
  readonly seed?: string;
  readonly timings?: AttentionTimings;
  readonly reducedMotion?: boolean;
}

let created = 0;

export function createPlayer(
  initial: CharacterFrame,
  options: PlayerOptions = {},
): CharacterPlayer {
  const id = `bot-player-${(created += 1)}`;
  let frame = initial;
  const character = new Character({
    look: frame.look,
    state: frame.state,
    size: frame.size,
    ...(frame.still === undefined ? {} : { still: frame.still }),
    reducedMotion: options.reducedMotion ?? false,
    seed: options.seed ?? id,
    ...(options.timings ? { timings: options.timings } : {}),
  });
  const render = () => sceneToSvg(character.scene(id), frame.size);
  let wall = Date.now();
  // The host stops stepping while the character rests; that time still passes for its moods.
  const sync = () => {
    const now = Date.now();
    if (!character.animating) character.elapse((now - wall) / 1000);
    wall = now;
  };
  const responsive = () => !(frame.still ?? frame.size < STILL_BELOW_PX);

  return {
    get playing() {
      return character.animating;
    },
    still: render,
    step(seconds) {
      wall = Date.now();
      return character.step(seconds) ? render() : null;
    },
    fidget() {
      sync();
      return character.fidget();
    },
    update(next) {
      sync();
      const previous = frame;
      frame = next;
      if (previous.look.shape !== next.look.shape || previous.look.color !== next.look.color)
        character.setLook(next.look);
      if (previous.size !== next.size || previous.still !== next.still)
        character.setSize(next.size, next.still);
      character.setState(next.state);
    },
    react(event) {
      sync();
      character.react(event);
    },
    attend(target) {
      if (!responsive()) return;
      sync();
      character.attend(target);
    },
    presence(present) {
      sync();
      character.presence(present);
    },
    setOrigin(x, y) {
      character.setOrigin(x, y, frame.size);
    },
  };
}

export { COLORS, SHAPES };

export const characterRenderer = { shapes: SHAPES, colors: COLORS, createPlayer };
