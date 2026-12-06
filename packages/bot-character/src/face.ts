import { num } from "./geometry.ts";
import { clamp, lerp } from "./math.ts";

/**
 * A face as independent dials, in the spirit of FACS action units and ARKit blend shapes:
 * expressions are named points in this space, and blending two faces blends every dial.
 */
export interface FaceParams {
  /** Eye height: 0 shut, 1 at rest, above 1 wide. */
  readonly open: number;
  /** Pushes the lower lid up into a happy arc. */
  readonly smile: number;
  /** Lowers and flattens the upper lid. */
  readonly squint: number;
  /** Positive slants the eyes in and down (resolve, effort); negative up and out (worry). */
  readonly tilt: number;
  readonly size: number;
  /** One eye larger than the other: a raised-brow look. */
  readonly asym: number;
  /** Mouth curve: -1 frown, 1 smile. */
  readonly mouth: number;
  readonly mouthOpen: number;
  readonly mouthWidth: number;
  /** The mouth only shows when an expression needs it; the resting face has none. */
  readonly mouthAlpha: number;
  readonly blush: number;
}

const NEUTRAL: FaceParams = {
  open: 1,
  smile: 0,
  squint: 0,
  tilt: 0,
  size: 1,
  asym: 0,
  mouth: 0,
  mouthOpen: 0,
  mouthWidth: 0.25,
  mouthAlpha: 0,
  blush: 0,
};

const face = (params: Partial<FaceParams>): FaceParams => ({ ...NEUTRAL, ...params });

export const EXPRESSIONS = {
  neutral: NEUTRAL,
  content: face({ smile: 0.35, mouth: 0.5, mouthAlpha: 0.7, mouthWidth: 0.18 }),
  happy: face({ smile: 1, open: 0.9, mouth: 1, mouthAlpha: 1, mouthWidth: 0.42, blush: 0.55 }),
  joyful: face({
    smile: 1,
    size: 1.03,
    mouth: 1,
    mouthOpen: 0.4,
    mouthAlpha: 1,
    mouthWidth: 0.5,
    blush: 0.8,
  }),
  relieved: face({
    smile: 0.8,
    open: 0.7,
    mouth: 0.55,
    mouthOpen: 0.22,
    mouthAlpha: 1,
    mouthWidth: 0.3,
    blush: 0.3,
  }),
  proud: face({
    smile: 0.55,
    squint: 0.15,
    mouth: 0.75,
    mouthAlpha: 0.9,
    mouthWidth: 0.3,
    blush: 0.25,
  }),
  focused: face({ squint: 0.28, tilt: 0.15 }),
  scanning: face({ squint: 0.18, open: 0.95 }),
  determined: face({ squint: 0.35, tilt: 0.55, mouth: -0.2, mouthAlpha: 0.55, mouthWidth: 0.22 }),
  effort: face({ squint: 0.7, tilt: 0.5, mouth: -0.3, mouthAlpha: 0.85, mouthWidth: 0.35 }),
  curious: face({
    open: 1.06,
    asym: 0.6,
    tilt: -0.1,
    mouth: 0.1,
    mouthOpen: 0.12,
    mouthAlpha: 0.5,
    mouthWidth: 0.1,
  }),
  pondering: face({
    squint: 0.25,
    tilt: -0.15,
    asym: 0.3,
    mouth: -0.15,
    mouthAlpha: 0.6,
    mouthWidth: 0.16,
  }),
  surprised: face({ open: 1.16, size: 1.12, mouthOpen: 0.55, mouthWidth: 0.1, mouthAlpha: 1 }),
  attentive: face({ open: 1.08, size: 1.06, smile: 0.05 }),
  hopeful: face({
    open: 1.05,
    size: 1.05,
    tilt: -0.35,
    mouth: 0.2,
    mouthAlpha: 0.6,
    mouthWidth: 0.18,
  }),
  listening: face({ asym: -0.3, tilt: -0.1, smile: 0.1, mouth: 0.2, mouthAlpha: 0.35 }),
  worried: face({ tilt: -0.6, open: 0.95, mouth: -0.45, mouthAlpha: 0.8, mouthWidth: 0.24 }),
  sad: face({
    tilt: -0.55,
    open: 0.7,
    squint: 0.1,
    size: 0.96,
    mouth: -0.55,
    mouthAlpha: 0.8,
    mouthWidth: 0.2,
  }),
  wince: face({
    open: 0.42,
    squint: 1,
    tilt: 0.65,
    mouth: -0.6,
    mouthOpen: 0.15,
    mouthAlpha: 1,
    mouthWidth: 0.34,
  }),
  sleepy: face({ open: 0.45, squint: 0.3, tilt: -0.1 }),
} satisfies Record<string, FaceParams>;

export type Expression = keyof typeof EXPRESSIONS;

export function mixFaces(from: FaceParams, to: FaceParams, t: number): FaceParams {
  const result: Record<string, number> = {};
  for (const key of Object.keys(NEUTRAL) as Array<keyof FaceParams>) {
    result[key] = lerp(from[key], to[key], t);
  }
  return result as unknown as FaceParams;
}

export interface EyeInput {
  readonly face: FaceParams;
  /** -1 for the left eye, 1 for the right. */
  readonly side: -1 | 1;
  readonly gazeX: number;
  readonly gazeY: number;
  /** 0 open, 1 shut: blinks on top of the expression. */
  readonly lids: number;
}

const EYE_W = 0.19;
const EYE_H = 0.34;
// The resting slant: the tops of both eyes lean slightly outward.
const BASE_SLANT = 7;
const KAPPA = 0.78;

/** One eye as a closed path, centred on (0, 0) in face space; place it with `eyeTransform`. */
export function eyePath({ face, side, gazeX, lids }: EyeInput): string {
  const sizeScale = face.size * (1 + face.asym * side * 0.12);
  // An eye on the far side of a turned head foreshortens.
  const turn = 1 - 0.18 * Math.max(0, -gazeX * side);
  const a = (EYE_W / 2) * sizeScale * (1 + 0.12 * face.smile) * turn;
  const h = EYE_H * sizeScale;
  const open = Math.max(0, face.open);
  const sideY = face.smile * h * 0.18;
  const top = (-h / 2) * open * (1 - 0.45 * face.squint);
  // A positive tilt lowers the inner half of the upper lid.
  const inner = top * (1 - 0.32 * face.tilt);
  const outer = top * (1 + 0.12 * face.tilt);
  let topL = side > 0 ? inner : outer;
  let topR = side > 0 ? outer : inner;
  let bottom = (h / 2) * open * (1 - 1.5 * face.smile);
  const minimum = 0.045;
  const shut = clamp(lids, 0, 1);
  const closedY = sideY + h * 0.06;
  topL = lerp(topL, closedY, shut);
  topR = lerp(topR, closedY, shut);
  bottom = lerp(bottom, closedY + minimum, shut);
  const topMid = (topL + topR) / 2;
  bottom = Math.max(bottom, topMid + minimum);
  const slope = (topR - topL) / (2 * a);
  const k = KAPPA;
  const p = (x: number, y: number) => `${num(x)} ${num(y)}`;
  return [
    `M${p(-a, sideY)}`,
    `C${p(-a, sideY + k * (topL - sideY))} ${p(-k * a, topMid - slope * k * a)} ${p(0, topMid)}`,
    `C${p(k * a, topMid + slope * k * a)} ${p(a, sideY + k * (topR - sideY))} ${p(a, sideY)}`,
    `C${p(a, sideY + k * (bottom - sideY))} ${p(k * a, bottom)} ${p(0, bottom)}`,
    `C${p(-k * a, bottom)} ${p(-a, sideY + k * (bottom - sideY))} ${p(-a, sideY)}Z`,
  ].join("");
}

/** Degrees an eye turns: the resting slant, minus the expression's tilt. */
export const eyeAngle = (face: FaceParams, side: -1 | 1) => side * (BASE_SLANT - face.tilt * 14);

/** The mouth as a closed path centred on (0, 0): a line when shut, a shape when open. */
export function mouthPath(face: FaceParams): string {
  const half = 0.08 + 0.13 * clamp(face.mouthWidth, 0, 1);
  const curve = clamp(face.mouth, -1, 1);
  const open = clamp(face.mouthOpen, 0, 1);
  const corner = -curve * 0.025;
  const upper = corner + curve * 0.14;
  const lower = upper + open * 0.36;
  // An open mouth pulls its lower handles outward, so it rounds into an "o" instead of a point.
  const spread = 0.55 + 0.4 * open;
  const p = (x: number, y: number) => `${num(x)} ${num(y)}`;
  return `M${p(-half, corner)}C${p(-half * 0.55, upper)} ${p(half * 0.55, upper)} ${p(half, corner)}C${p(half * spread, lower)} ${p(-half * spread, lower)} ${p(-half, corner)}Z`;
}
