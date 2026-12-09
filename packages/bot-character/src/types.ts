/** Every state an avatar can show: the bot's activities plus the two beats around work. */
export const CHARACTER_STATES = [
  "idle",
  "thinking",
  "working",
  "browsing",
  "searching",
  "reading",
  "viewing",
  "editing",
  "testing",
  "building",
  "committing",
  "operating",
  "delegating",
  "recalling",
  "remembering",
  "consulting",
  "handingOff",
  "needsApproval",
  "needsAnswer",
  "failed",
  "arrived",
  "finished",
] as const;

export type CharacterState = (typeof CHARACTER_STATES)[number];

/** One-shot reactions layered over whatever state is showing. */
export const CHARACTER_EVENTS = [
  "testPassed",
  "testFailed",
  "resultReturned",
  "userReplied",
] as const;

export type CharacterEvent = (typeof CHARACTER_EVENTS)[number];

export interface CharacterLook {
  readonly shape: string;
  readonly color: string;
}

/** What a host asks for: `size` is CSS pixels on web and points on mobile. */
export interface CharacterFrame {
  readonly look: CharacterLook;
  readonly state: CharacterState;
  readonly size: number;
  /** A still character rests and fills its box. Unset, it is still only below 28px. */
  readonly still?: boolean;
}

export interface CharacterOption {
  readonly id: string;
  readonly label: string;
}

export interface CharacterColor extends CharacterOption {
  /** A CSS colour, for swatches and for the letter shown where no renderer is present. */
  readonly value: string;
}

export type Point = readonly [number, number];
