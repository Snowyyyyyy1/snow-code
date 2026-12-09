import type { Expression } from "./face.ts";
import { EASES, type EaseName } from "./math.ts";

/**
 * Motion channels, additive offsets in body units: x, y move the body (y up is negative); rot in
 * degrees about the base; stretch is volume-preserving; lids 0 open to 1 shut; gx, gy gaze (-1..1);
 * turn swings the face sideways; morph forms the glyph (0 body, 1 glyph).
 */
export const CHANNELS = [
  "x",
  "y",
  "rot",
  "stretch",
  "scale",
  "lids",
  "gx",
  "gy",
  "turn",
  "morph",
] as const;

export type Channel = (typeof CHANNELS)[number];

export type Pose = Record<Channel, number>;

export const zeroPose = (): Pose => ({
  x: 0,
  y: 0,
  rot: 0,
  stretch: 0,
  scale: 0,
  lids: 0,
  gx: 0,
  gy: 0,
  turn: 0,
  morph: 0,
});

export type PoseOffset = Partial<Pose>;

/** A keyframe: the value reached at `t` seconds, arriving with `e` (default ease in and out). */
export interface Key {
  readonly t: number;
  readonly v: number;
  readonly e?: EaseName;
}

export const k = (t: number, v: number, e?: EaseName): Key =>
  e === undefined ? { t, v } : { t, v, e };

/** A one-shot action: keyframed channel offsets plus the faces it passes through. */
export interface Clip {
  readonly duration: number;
  readonly tracks: Partial<Record<Channel, ReadonlyArray<Key>>>;
  /** From each `t` on, the face shows this expression (until the next entry or the end). */
  readonly faces?: ReadonlyArray<readonly [t: number, face: Expression]>;
}

export function evalTrack(keys: ReadonlyArray<Key>, t: number): number {
  const first = keys[0];
  if (first === undefined) return 0;
  if (t <= first.t) return first.v;
  for (let index = 1; index < keys.length; index += 1) {
    const key = keys[index]!;
    if (t <= key.t) {
      const previous = keys[index - 1]!;
      const span = key.t - previous.t;
      const u = span <= 0 ? 1 : (t - previous.t) / span;
      return previous.v + (key.v - previous.v) * EASES[key.e ?? "inOut"](u);
    }
  }
  return keys.at(-1)!.v;
}

export function addOffset(pose: Pose, offset: PoseOffset, weight = 1) {
  for (const channel of CHANNELS) {
    const value = offset[channel];
    if (value !== undefined) pose[channel] += value * weight;
  }
}

export function addClip(pose: Pose, clip: Clip, t: number, weight = 1) {
  for (const channel of CHANNELS) {
    const keys = clip.tracks[channel];
    if (keys !== undefined) pose[channel] += evalTrack(keys, t) * weight;
  }
}

export function clipFace(clip: Clip, t: number): Expression | null {
  let face: Expression | null = null;
  for (const [at, expression] of clip.faces ?? []) {
    if (t >= at) face = expression;
  }
  return face;
}

/** A natural blink: quick to close, a touch slower to open. */
export const blinkClip: Clip = {
  duration: 0.24,
  tracks: { lids: [k(0, 0), k(0.07, 1, "in"), k(0.11, 1), k(0.24, 0, "out")] },
};
