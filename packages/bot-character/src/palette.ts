import { clamp } from "./math.ts";

/** The tones one colour paints with. Glyph details name a tone, never a colour. */
export interface Paint {
  /** The body's main colour; also the swatch. */
  readonly body: string;
  /** Highlights inside a glyph. */
  readonly light: string;
  /** Glyph folds and shadows. */
  readonly shade: string;
  /** Glyph lines. Eyes and mouth are holes, not ink. */
  readonly ink: string;
  /** Glass, paper and screens inside a glyph. */
  readonly paper: string;
  readonly blush: string;
}

export type Tone = keyof Paint;

interface Hue {
  readonly id: string;
  readonly label: string;
  /** OKLCH lightness, chroma and hue of the body colour. */
  readonly l: number;
  readonly c: number;
  readonly h: number;
}

// Picked in OKLCH so every body sits near the same perceived weight; yellow runs lighter because
// a dark yellow reads as olive. Blue is measured from the app's current Lumi, rgb(16 132 254).
const HUES: ReadonlyArray<Hue> = [
  { id: "blue", label: "Blue", l: 0.624, c: 0.2039, h: 255.6 },
  { id: "teal", label: "Teal", l: 0.74, c: 0.105, h: 196 },
  { id: "green", label: "Green", l: 0.75, c: 0.13, h: 150 },
  { id: "yellow", label: "Yellow", l: 0.85, c: 0.135, h: 92 },
  { id: "orange", label: "Orange", l: 0.76, c: 0.145, h: 56 },
  { id: "coral", label: "Coral", l: 0.71, c: 0.145, h: 26 },
  { id: "pink", label: "Pink", l: 0.75, c: 0.12, h: 350 },
  { id: "violet", label: "Violet", l: 0.67, c: 0.13, h: 298 },
  { id: "slate", label: "Slate", l: 0.66, c: 0.025, h: 256 },
];

export const DEFAULT_COLOR = "blue";

// Ids the earlier renderer stored in bot.json, read as the nearest colour here.
const LEGACY_COLORS: Readonly<Record<string, string>> = {
  cyan: "teal",
  red: "coral",
  magenta: "pink",
  gray: "slate",
  black: "slate",
  brown: "orange",
};

const toLinear = (l: number, a: number, b: number) => {
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;
  const L = l_ ** 3;
  const M = m_ ** 3;
  const S = s_ ** 3;
  return [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ] as const;
};

const inGamut = (rgb: ReadonlyArray<number>) =>
  rgb.every((value) => value >= -1e-4 && value <= 1 + 1e-4);

const encode = (linear: number) => {
  const value = clamp(linear, 0, 1);
  const srgb = value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
  return Math.round(srgb * 255)
    .toString(16)
    .padStart(2, "0");
};

/** An OKLCH colour as sRGB hex, losing chroma until it fits the gamut. */
export function oklch(l: number, c: number, h: number): string {
  const angle = (h * Math.PI) / 180;
  let chroma = c;
  let rgb = toLinear(l, chroma * Math.cos(angle), chroma * Math.sin(angle));
  while (!inGamut(rgb) && chroma > 0) {
    chroma = Math.max(0, chroma - 0.004);
    rgb = toLinear(l, chroma * Math.cos(angle), chroma * Math.sin(angle));
  }
  return `#${rgb.map(encode).join("")}`;
}

const paintOf = ({ l, c, h }: Hue): Paint => ({
  body: oklch(l, c, h),
  light: oklch(Math.min(0.97, l + 0.075), c * 0.8, h),
  shade: oklch(l - 0.085, c * 1.05, h + 4),
  ink: oklch(0.27, Math.min(0.06, c * 0.45), h),
  paper: oklch(0.965, c * 0.18, h),
  blush: oklch(0.72, 0.13, 18),
});

const PAINTS = new Map(HUES.map((hue) => [hue.id, paintOf(hue)]));

export const COLORS = HUES.map((hue) => ({
  id: hue.id,
  label: hue.label,
  value: PAINTS.get(hue.id)!.body,
}));

/** A stored colour id as one this palette draws; unknown ids get the default. */
export function colorId(id: string): string {
  if (PAINTS.has(id)) return id;
  return LEGACY_COLORS[id] ?? DEFAULT_COLOR;
}

export const paintFor = (id: string): Paint => PAINTS.get(colorId(id))!;
