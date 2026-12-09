import { resampleOutline } from "./geometry.ts";
import type { CharacterOption, Point } from "./types.ts";

/**
 * Body space: the body is about two units wide, centred on x = 0, standing on the ground at
 * y = 1 (y points down). Faces, glyphs and every motion channel are measured in these units.
 */
/** One eye's place relative to the face centre, in face units. */
export interface EyeSeat {
  readonly x: number;
  readonly y: number;
  /** Degrees the eye leans; negative tops lean left. */
  readonly angle: number;
  /** Narrows an eye on the far side of a body seen from three quarters; 1 faces the viewer. */
  readonly width: number;
}

/** Where the face sits and how its eyes are laid out. Glyphs move the centre and scale only. */
export interface FaceSeat {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  /** A resting eye: a capsule this wide and long, in face units. */
  readonly eyeWidth: number;
  readonly eyeLength: number;
  /** Left eye, then right. */
  readonly eyes: readonly [EyeSeat, EyeSeat];
}

export interface Body {
  readonly id: string;
  readonly label: string;
  readonly outline: ReadonlyArray<Point>;
  readonly face: FaceSeat;
}

/** A face looking straight out: two upright eyes leaning slightly outward. */
const facing = (y: number, gap: number, scale: number): FaceSeat => ({
  x: 0,
  y,
  scale,
  eyeWidth: 0.19,
  eyeLength: 0.34,
  eyes: [
    { x: -gap / 2, y: 0, angle: -7, width: 1 },
    { x: gap / 2, y: 0, angle: 7, width: 1 },
  ],
});

interface BodyRecipe {
  readonly id: string;
  readonly label: string;
  /** Half-width and half-height. */
  readonly w: number;
  readonly h: number;
  /** Superellipse exponent: 2 is an ellipse, higher is squarer. */
  readonly n: number;
  /** How much wider the bottom is than the top. */
  readonly settle?: number;
  /** Narrows the top into a point. */
  readonly pinch?: number;
  readonly lobes?: number;
  readonly lobeDepth?: number;
  readonly tilt?: number;
  readonly face: FaceSeat;
}

const RECIPES: ReadonlyArray<BodyRecipe> = [
  {
    id: "blob",
    label: "Blob",
    // The app's Lumi, measured from its pixels with preview/compare.ts: a round body, and a
    // three-quarter face looking up and right whose far eye is narrower.
    w: 1,
    h: 1,
    n: 2,
    face: {
      x: 0.338,
      y: -0.437,
      scale: 1,
      eyeWidth: 0.248,
      eyeLength: 0.548,
      eyes: [
        { x: -0.235, y: 0.11, angle: -35.5, width: 1 },
        { x: 0.235, y: -0.11, angle: -35.5, width: 0.646 },
      ],
    },
  },
  {
    id: "bun",
    label: "Bun",
    w: 1.08,
    h: 0.76,
    n: 2.35,
    settle: 0.12,
    face: facing(0.14, 0.54, 0.95),
  },
  {
    id: "pillar",
    label: "Pillar",
    w: 0.78,
    h: 1.02,
    n: 3.1,
    settle: 0.03,
    face: facing(-0.22, 0.44, 0.95),
  },
  {
    id: "pebble",
    label: "Pebble",
    w: 1.04,
    h: 0.84,
    n: 2.05,
    settle: 0.05,
    tilt: -7,
    face: facing(0.02, 0.5, 1),
  },
  {
    id: "puff",
    label: "Puff",
    w: 1,
    h: 0.9,
    n: 2.2,
    settle: 0.06,
    lobes: 7,
    lobeDepth: 0.035,
    face: facing(-0.04, 0.5, 1),
  },
  {
    id: "gumdrop",
    label: "Gumdrop",
    w: 1.02,
    h: 0.95,
    n: 2.4,
    settle: 0.16,
    pinch: 0.42,
    face: facing(0.1, 0.5, 0.95),
  },
];

function outlineOf(recipe: BodyRecipe): Array<Point> {
  const samples = 180;
  const raw: Array<Point> = [];
  const exponent = 2 / recipe.n;
  const tilt = ((recipe.tilt ?? 0) * Math.PI) / 180;
  for (let index = 0; index < samples; index += 1) {
    const theta = (index / samples) * Math.PI * 2;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    let x = recipe.w * Math.sign(c) * Math.abs(c) ** exponent;
    let y = recipe.h * Math.sign(s) * Math.abs(s) ** exponent;
    x *= 1 + (recipe.settle ?? 0) * (y / recipe.h);
    x *= 1 - (recipe.pinch ?? 0) * Math.max(0, -y / recipe.h) ** 1.6;
    const lobe = 1 + (recipe.lobeDepth ?? 0) * Math.cos((recipe.lobes ?? 0) * theta);
    x *= lobe;
    y *= lobe;
    raw.push([x * Math.cos(tilt) - y * Math.sin(tilt), x * Math.sin(tilt) + y * Math.cos(tilt)]);
  }
  const bottom = Math.max(...raw.map(([, y]) => y));
  return resampleOutline(raw.map(([x, y]) => [x, y + 1 - bottom] as const));
}

const BODIES = new Map<string, Body>(
  RECIPES.map((recipe) => [
    recipe.id,
    { id: recipe.id, label: recipe.label, outline: outlineOf(recipe), face: recipe.face },
  ]),
);

export const DEFAULT_SHAPE = "blob";

// Shape ids the earlier renderer stored in bot.json, read as the closest body here.
const LEGACY_SHAPES: Readonly<Record<string, string>> = {
  bean: "pebble",
  egg: "blob",
  squircle: "bun",
  tablet: "pillar",
  capsule: "pillar",
  cylinder: "pillar",
  dome: "bun",
  arch: "bun",
  cloud: "puff",
  flower: "puff",
  clover: "puff",
  teardrop: "gumdrop",
  leaf: "gumdrop",
  mochi: "bun",
};

export const SHAPES: ReadonlyArray<CharacterOption> = RECIPES.map(({ id, label }) => ({
  id,
  label,
}));

/** A stored shape id as one this renderer draws; unknown ids get the default. */
export function shapeId(id: string): string {
  if (BODIES.has(id)) return id;
  return LEGACY_SHAPES[id] ?? DEFAULT_SHAPE;
}

export const bodyFor = (id: string): Body => BODIES.get(shapeId(id))!;
