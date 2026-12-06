import type { BotAvatarMaterial } from "@t3tools/contracts";

/**
 * Redraws one character frame as text, reading only its pixels, so any engine can supply the frame.
 * ascii matches each cell's 2×3 ink against the glyphs' own (`#` where the body is full); braille
 * dithers 2×4 dots. Glyphs sit on a tint masked by the frame's ink, so the outline stays sharp.
 */
export type TextMaterial = Exclude<BotAvatarMaterial, "solid">;
export type Rgb = readonly [number, number, number];

// A monospace cell is 0.6 as wide as it is tall.
const CELL_ASPECT = 0.6;
// Sample pixels per cell in the raster the frame is drawn into.
const SUB_X = 6;
const SUB_Y = 10;
const FONT_STACK = `ui-monospace, Menlo, "SF Mono", monospace`;

/** CSS pixels per cell. Smaller cells stop reading as glyphs; larger ones lose the face. */
const CELL_WIDTH: Record<TextMaterial, number> = { ascii: 5, braille: 5.5 };

/** How far the tint leans towards the background, so the glyphs drawn in the frame colour show on it. */
const TINT_MIX: Record<TextMaterial, number> = { ascii: 0.3, braille: 0.4 };

// A pixel this far from the background, in RGB distance, counts as full ink.
const FULL_INK = 250;

const FILL_GLYPH = "#";
const ASCII_GLYPHS = [..." .,:;'`\"-_~^=+*!|/\\()[]<>{}", FILL_GLYPH];
// A cell whose six regions all reach this is a flat fill.
const FILL_THRESHOLD = 0.9;
const REGION_COLS = 2;
const REGION_ROWS = 3;
const DIMS = REGION_COLS * REGION_ROWS;
// Edge contrast: a brighter neighbour dims the region beside it, so / \ | _ hug the outline.
const DIRECTIONAL = 3;
// In-cell contrast: spreads the regions apart before matching.
const GLOBAL = 2;
const QUANT = 12;

// Braille dot to code point bit: left column 1,2,3,7; right column 4,5,6,8.
const BRAILLE_BIT = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
] as const;
const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(
  (v) => (v + 0.5) / 16 - 0.5,
);

const regionRowOf = (y: number) => Math.min(REGION_ROWS - 1, Math.floor((y * REGION_ROWS) / SUB_Y));
const regionColOf = (x: number) => Math.min(REGION_COLS - 1, Math.floor((x * REGION_COLS) / SUB_X));
const brailleRowOf = (y: number) => Math.min(3, Math.floor((y * 4) / SUB_Y));
const brailleColOf = (x: number) => (x < SUB_X / 2 ? 0 : 1);

/** Columns for an avatar `size` CSS pixels wide. */
const materialColumns = (material: TextMaterial, size: number) =>
  Math.max(8, Math.round(size / CELL_WIDTH[material]));

/** The side, in pixels, to draw a frame at before `renderMaterial` samples it. */
export const materialRasterSide = (material: TextMaterial, size: number) =>
  materialColumns(material, size) * SUB_X;

// Rendering is synchronous, so every avatar shares these scratch canvases.
let scratch: {
  readonly raster: CanvasRenderingContext2D;
  readonly tint: CanvasRenderingContext2D;
} | null = null;
function scratchContexts() {
  scratch ??= {
    raster: document.createElement("canvas").getContext("2d", { willReadFrequently: true })!,
    tint: document.createElement("canvas").getContext("2d")!,
  };
  return scratch;
}

/** Sizes a monospace font so one advance is exactly `cellW`, centred in the cell's height. */
function fontFor(g: CanvasRenderingContext2D, cellW: number) {
  g.font = `100px ${FONT_STACK}`;
  const advance = g.measureText("M").width / 100;
  const font = `${cellW / advance}px ${FONT_STACK}`;
  g.font = font;
  const m = g.measureText("Mg");
  const ascent = m.fontBoundingBoxAscent;
  const descent = m.fontBoundingBoxDescent;
  return {
    font,
    offsetX: 0,
    baseline: (cellH: number) => (cellH - (ascent + descent)) / 2 + ascent,
  };
}

/** Braille glyphs are often smaller than the cell: scale `⣿`'s ink box to fill it, so dots don't go grey. */
function brailleFontFor(g: CanvasRenderingContext2D, cellW: number, cellH: number) {
  g.font = `100px ${FONT_STACK}`;
  const m = g.measureText("⣿");
  const inkW = (m.actualBoundingBoxRight + m.actualBoundingBoxLeft) / 100;
  const inkH = (m.actualBoundingBoxAscent + m.actualBoundingBoxDescent) / 100;
  const px = Math.min((cellW * 0.9) / inkW, (cellH * 0.9) / inkH);
  const ascent = (m.actualBoundingBoxAscent / 100) * px;
  const left = (m.actualBoundingBoxLeft / 100) * px;
  return {
    font: `${px}px ${FONT_STACK}`,
    offsetX: (cellW - inkW * px) / 2 + left,
    baseline: (cellH: number) => (cellH - inkH * px) / 2 + ascent,
  };
}

let glyphShapes: {
  readonly vectors: ReadonlyArray<Float64Array>;
  readonly cache: Map<number, number>;
} | null = null;

/** Each ASCII glyph's ink in the 2×3 regions, measured from the font once. */
function asciiGlyphShapes() {
  if (glyphShapes !== null) return glyphShapes;
  const scale = 8;
  const w = SUB_X * scale;
  const h = SUB_Y * scale;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext("2d", { willReadFrequently: true })!;
  const metrics = fontFor(g, w);
  const vectors = ASCII_GLYPHS.map((glyph) => {
    g.clearRect(0, 0, w, h);
    g.fillStyle = "#000";
    g.font = metrics.font;
    g.textBaseline = "alphabetic";
    g.fillText(glyph, 0, metrics.baseline(h));
    const data = g.getImageData(0, 0, w, h).data;
    const v = new Float64Array(DIMS);
    const n = new Float64Array(DIMS);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const r = regionRowOf(y / scale) * REGION_COLS + regionColOf(x / scale);
        v[r]! += data[(y * w + x) * 4 + 3]! / 255;
        n[r]!++;
      }
    for (let i = 0; i < DIMS; i++) v[i]! /= n[i]!;
    return v;
  });
  const max = new Float64Array(DIMS);
  for (const v of vectors) for (let i = 0; i < DIMS; i++) max[i] = Math.max(max[i]!, v[i]!);
  for (const v of vectors) for (let i = 0; i < DIMS; i++) v[i]! /= max[i]! || 1;
  glyphShapes = { vectors, cache: new Map() };
  return glyphShapes;
}

function matchGlyph(v: Float64Array): number {
  const { vectors, cache } = asciiGlyphShapes();
  let key = 0;
  for (let i = 0; i < DIMS; i++) key = key * QUANT + Math.min(QUANT - 1, Math.floor(v[i]! * QUANT));
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let best = 0;
  let bestDistance = Infinity;
  for (let gi = 0; gi < vectors.length; gi++) {
    const gv = vectors[gi]!;
    let d = 0;
    for (let i = 0; i < DIMS; i++) {
      const e = gv[i]! - v[i]!;
      d += e * e;
    }
    if (d < bestDistance) {
      bestDistance = d;
      best = gi;
    }
  }
  cache.set(key, best);
  return best;
}

function asciiGlyphs(
  ink: Float32Array,
  cols: number,
  rows: number,
  W: number,
  H: number,
): string[] {
  const chars: string[] = Array.from({ length: cols * rows });
  const RW = cols * REGION_COLS;
  const RH = rows * REGION_ROWS;
  const region = new Float32Array(RW * RH);
  const count = new Float32Array(RW * RH);
  for (let y = 0; y < H; y++) {
    const ry = Math.floor(y / SUB_Y) * REGION_ROWS + regionRowOf(y % SUB_Y);
    for (let x = 0; x < W; x++) {
      const rx = Math.floor(x / SUB_X) * REGION_COLS + regionColOf(x % SUB_X);
      region[ry * RW + rx]! += ink[y * W + x]!;
      count[ry * RW + rx]!++;
    }
  }
  for (let i = 0; i < region.length; i++) region[i]! /= count[i]!;
  const at = (x: number, y: number) =>
    x < 0 || y < 0 || x >= RW || y >= RH ? 0 : region[y * RW + x]!;
  const v = new Float64Array(DIMS);
  for (let cy = 0; cy < rows; cy++)
    for (let cx = 0; cx < cols; cx++) {
      let any = 0;
      let low = 1;
      for (let ry = 0; ry < REGION_ROWS; ry++)
        for (let rx = 0; rx < REGION_COLS; rx++) {
          const gx = cx * REGION_COLS + rx;
          const gy = cy * REGION_ROWS + ry;
          let value = at(gx, gy);
          low = Math.min(low, value);
          let outside = 0;
          if (rx === 0) outside = Math.max(outside, at(gx - 1, gy));
          if (rx === REGION_COLS - 1) outside = Math.max(outside, at(gx + 1, gy));
          if (ry === 0) outside = Math.max(outside, at(gx, gy - 1));
          if (ry === REGION_ROWS - 1) outside = Math.max(outside, at(gx, gy + 1));
          const top = Math.max(value, outside);
          if (top > 0) value = Math.pow(value / top, DIRECTIONAL) * top;
          v[ry * REGION_COLS + rx] = value;
          any = Math.max(any, value);
        }
      const cell = cy * cols + cx;
      if (low >= FILL_THRESHOLD) {
        chars[cell] = FILL_GLYPH;
        continue;
      }
      if (any > 0) for (let i = 0; i < DIMS; i++) v[i] = Math.pow(v[i]! / any, GLOBAL) * any;
      chars[cell] = any < 0.04 ? " " : ASCII_GLYPHS[matchGlyph(v)]!;
    }
  return chars;
}

function brailleGlyphs(ink: Float32Array, cols: number, rows: number, W: number): string[] {
  const chars: string[] = Array.from({ length: cols * rows });
  const dots = new Float32Array(8);
  const n = new Float32Array(8);
  for (let cy = 0; cy < rows; cy++)
    for (let cx = 0; cx < cols; cx++) {
      dots.fill(0);
      n.fill(0);
      for (let y = 0; y < SUB_Y; y++)
        for (let x = 0; x < SUB_X; x++) {
          const d = brailleRowOf(y) * 2 + brailleColOf(x);
          dots[d]! += ink[(cy * SUB_Y + y) * W + cx * SUB_X + x]!;
          n[d]!++;
        }
      let code = 0;
      for (let dy = 0; dy < 4; dy++)
        for (let dx = 0; dx < 2; dx++) {
          const value = dots[dy * 2 + dx]! / n[dy * 2 + dx]!;
          const gx = cx * 2 + dx;
          const gy = cy * 4 + dy;
          const threshold = 0.22 + BAYER4[(gy % 4) * 4 + (gx % 4)]! * 0.3;
          if (value > threshold) code |= BRAILLE_BIT[dy]![dx]!;
        }
      chars[cy * cols + cx] = code === 0 ? " " : String.fromCharCode(0x2800 + code);
    }
  return chars;
}

interface MaterialTarget {
  readonly canvas: HTMLCanvasElement;
  readonly material: TextMaterial;
  /** The avatar's side in CSS pixels. */
  readonly size: number;
  readonly dpr: number;
  /** The surface behind the avatar: ink is distance from it, and tints lean towards it. */
  readonly background: Rgb;
}

/** Draws `frame` into `target.canvas` as text. */
export function renderMaterial(frame: CanvasImageSource, target: MaterialTarget): void {
  const { material, size, dpr, background } = target;
  const [br, bg, bb] = background;
  const cols = materialColumns(material, size);
  const rows = Math.round(cols * CELL_ASPECT);
  const W = cols * SUB_X;
  const H = rows * SUB_Y;
  const { raster, tint: tintContext } = scratchContexts();
  if (raster.canvas.width !== W || raster.canvas.height !== H) {
    raster.canvas.width = W;
    raster.canvas.height = H;
  }
  raster.clearRect(0, 0, W, H);
  raster.drawImage(frame, 0, 0, W, H);
  const px = raster.getImageData(0, 0, W, H).data;

  const ink = new Float32Array(W * H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    const a = px[p + 3]! / 255;
    const r = px[p]! * a + br * (1 - a);
    const g = px[p + 1]! * a + bg * (1 - a);
    const b = px[p + 2]! * a + bb * (1 - a);
    ink[i] = Math.min(1, Math.hypot(r - br, g - bg, b - bb) / FULL_INK);
  }

  // Each cell's colour, weighted by ink so edges are not washed out by the background.
  const colors: string[] = Array.from({ length: cols * rows });
  const cellRgb = new Float32Array(cols * rows * 3);
  for (let cy = 0; cy < rows; cy++)
    for (let cx = 0; cx < cols; cx++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let w = 0;
      for (let y = 0; y < SUB_Y; y++)
        for (let x = 0; x < SUB_X; x++) {
          const i = (cy * SUB_Y + y) * W + cx * SUB_X + x;
          const k = (px[i * 4 + 3]! / 255) * (0.15 + ink[i]!);
          r += px[i * 4]! * k;
          g += px[i * 4 + 1]! * k;
          b += px[i * 4 + 2]! * k;
          w += k;
        }
      const cell = cy * cols + cx;
      if (w === 0) continue;
      cellRgb[cell * 3] = r / w;
      cellRgb[cell * 3 + 1] = g / w;
      cellRgb[cell * 3 + 2] = b / w;
      colors[cell] = `rgb(${(r / w) | 0},${(g / w) | 0},${(b / w) | 0})`;
    }

  // The tint under the glyphs: each cell's colour leaning towards the background, masked by the
  // frame's own ink at full resolution, so the outline and eye holes stay sharp at any cell size.
  const tint = new ImageData(W, H);
  const mix = TINT_MIX[material];
  for (let y = 0; y < H; y++) {
    const cy = Math.floor(y / SUB_Y);
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const cell = cy * cols + Math.floor(x / SUB_X);
      if (colors[cell] === undefined) continue;
      tint.data[i * 4] = cellRgb[cell * 3]! * (1 - mix) + br * mix;
      tint.data[i * 4 + 1] = cellRgb[cell * 3 + 1]! * (1 - mix) + bg * mix;
      tint.data[i * 4 + 2] = cellRgb[cell * 3 + 2]! * (1 - mix) + bb * mix;
      tint.data[i * 4 + 3] = 255 * ink[i]!;
    }
  }

  const chars =
    material === "ascii" ? asciiGlyphs(ink, cols, rows, W, H) : brailleGlyphs(ink, cols, rows, W);

  const { canvas } = target;
  const side = Math.round(size * dpr);
  if (canvas.width !== side || canvas.height !== side) {
    canvas.width = side;
    canvas.height = side;
  }
  const out = canvas.getContext("2d")!;
  const cellW = size / cols;
  const cellH = size / rows;
  out.setTransform(dpr, 0, 0, dpr, 0, 0);
  out.clearRect(0, 0, size, size);
  if (tintContext.canvas.width !== W || tintContext.canvas.height !== H) {
    tintContext.canvas.width = W;
    tintContext.canvas.height = H;
  }
  tintContext.putImageData(tint, 0, 0);
  out.imageSmoothingEnabled = true;
  out.globalCompositeOperation = "source-over";
  out.drawImage(tintContext.canvas, 0, 0, size, size);
  // Glyphs land only on the tint, so the outline and eye holes keep the frame's own edges.
  out.globalCompositeOperation = "source-atop";

  const metrics = material === "ascii" ? fontFor(out, cellW) : brailleFontFor(out, cellW, cellH);
  out.font = metrics.font;
  out.textBaseline = "alphabetic";
  const baseline = metrics.baseline(cellH);
  // Batches glyphs by colour, so fillStyle changes once per colour.
  const groups = new Map<string, number[]>();
  for (let i = 0; i < chars.length; i++) {
    const color = colors[i];
    if (chars[i] === " " || color === undefined) continue;
    const list = groups.get(color);
    if (list === undefined) groups.set(color, [i]);
    else list.push(i);
  }
  for (const [color, cells] of groups) {
    out.fillStyle = color;
    for (const i of cells) {
      const cx = i % cols;
      const cy = (i - cx) / cols;
      // Device-pixel aligned, so braille dots are not smeared into stripes.
      const x = Math.round((cx * cellW + metrics.offsetX) * dpr) / dpr;
      const y = Math.round((cy * cellH + baseline) * dpr) / dpr;
      out.fillText(chars[i]!, x, y);
    }
  }
}
