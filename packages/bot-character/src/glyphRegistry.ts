import { resampleOutline } from "./geometry.ts";
import type { Paint } from "./palette.ts";
import type { SceneNode } from "./scene.ts";
import type { Point } from "./types.ts";

/** How much a glyph may draw at the size it is shown. */
export type Detail = "full" | "medium" | "small";

export interface GlyphFrame {
  /** Seconds since the glyph started forming. */
  readonly t: number;
  readonly paint: Paint;
  readonly detail: Detail;
}

/** Offsets a glyph adds to the body's motion while it is shown, in body units and degrees. */
export interface GlyphMotion {
  readonly x?: number;
  readonly y?: number;
  readonly rot?: number;
  readonly stretch?: number;
}

/**
 * A shape the body turns into. Everything is in body space (see `bodies.ts`): the outline is
 * what the body's silhouette morphs to, `details` draw on top once it has formed.
 */
export interface GlyphSpec {
  readonly id: string;
  readonly label: string;
  /** A closed outline; any point count, it is resampled. */
  readonly outline: ReadonlyArray<Point>;
  /** Where the eyes ride on the glyph, if they stay; without a seat they close and fade. */
  readonly eyes?: { readonly x: number; readonly y: number; readonly scale: number };
  /** Sizes below which the eyes leave even when there is a seat. */
  readonly eyesFrom?: Detail;
  readonly details: (frame: GlyphFrame) => ReadonlyArray<SceneNode>;
  readonly motion?: (t: number) => GlyphMotion;
}

export interface Glyph extends GlyphSpec {
  readonly points: ReadonlyArray<Point>;
}

const GLYPHS = new Map<string, Glyph>();

/** Adds or replaces a glyph. States name glyphs by id, so a new glyph needs no engine change. */
export function registerGlyph(spec: GlyphSpec): Glyph {
  const glyph: Glyph = { ...spec, points: resampleOutline(spec.outline) };
  GLYPHS.set(spec.id, glyph);
  return glyph;
}

export const glyphFor = (id: string): Glyph | undefined => GLYPHS.get(id);

export const glyphIds = (): ReadonlyArray<string> => [...GLYPHS.keys()];
