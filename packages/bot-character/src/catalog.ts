import { DEFAULT_SHAPE, SHAPES, shapeId } from "./bodies.ts";
import { COLORS, colorId, DEFAULT_COLOR } from "./palette.ts";
import type { CharacterLook } from "./types.ts";

export { COLORS, DEFAULT_COLOR, DEFAULT_SHAPE, SHAPES };

/**
 * A stored look (bot.json's `character` avatar) as ids this renderer draws. Ids from the earlier
 * renderer map to the nearest shape and colour; anything unknown gets the defaults.
 */
export function migrateLook(look: CharacterLook): CharacterLook {
  return { shape: shapeId(look.shape), color: colorId(look.color) };
}
