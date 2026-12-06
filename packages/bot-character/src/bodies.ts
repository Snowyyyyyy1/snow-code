import { resampleOutline } from "./geometry.ts";
import type { CharacterOption, Point } from "./types.ts";

/**
 * Body space: the body is about two units wide, centred on x = 0, standing on the ground at
 * y = 1 (y points down). Faces, glyphs and every motion channel are measured in these units.
 */
export interface Body {
  readonly id: string;
  readonly label: string;
  readonly outline: ReadonlyArray<Point>;
  /** Where the eyes sit: their centre height, the distance between them and their scale. */
  readonly face: { readonly y: number; readonly gap: number; readonly scale: number };
}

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
  readonly face: Body["face"];
}

const RECIPES: ReadonlyArray<BodyRecipe> = [
  {
    id: "blob",
    label: "Blob",
    w: 1,
    h: 0.93,
    n: 2.5,
    settle: 0.07,
    face: { y: -0.08, gap: 0.5, scale: 1 },
  },
  {
    id: "bun",
    label: "Bun",
    w: 1.08,
    h: 0.76,
    n: 2.35,
    settle: 0.12,
    face: { y: 0.14, gap: 0.54, scale: 0.95 },
  },
  {
    id: "pillar",
    label: "Pillar",
    w: 0.78,
    h: 1.02,
    n: 3.1,
    settle: 0.03,
    face: { y: -0.22, gap: 0.44, scale: 0.95 },
  },
  {
    id: "pebble",
    label: "Pebble",
    w: 1.04,
    h: 0.84,
    n: 2.05,
    settle: 0.05,
    tilt: -7,
    face: { y: 0.02, gap: 0.5, scale: 1 },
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
    face: { y: -0.04, gap: 0.5, scale: 1 },
  },
  {
    id: "gumdrop",
    label: "Gumdrop",
    w: 1.02,
    h: 0.95,
    n: 2.4,
    settle: 0.16,
    pinch: 0.42,
    face: { y: 0.1, gap: 0.5, scale: 0.95 },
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
