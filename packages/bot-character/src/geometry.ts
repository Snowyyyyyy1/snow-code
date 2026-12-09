import type { Point } from "./types.ts";

/** Points every silhouette is resampled to, so a body and a glyph morph point for point. */
export const OUTLINE_POINTS = 72;

type Outline = ReadonlyArray<Point>;

/**
 * Draws a closed outline as a dense polyline. Arcs take angles in degrees, measured clockwise
 * from +x because y points down.
 */
export class Pen {
  readonly points: Array<Point> = [];

  to(x: number, y: number): this {
    this.points.push([x, y]);
    return this;
  }

  arc(cx: number, cy: number, r: number, fromDeg: number, toDeg: number, ry = r): this {
    const steps = Math.max(4, Math.ceil(Math.abs(toDeg - fromDeg) / 6));
    for (let index = 0; index <= steps; index += 1) {
      const angle = ((fromDeg + ((toDeg - fromDeg) * index) / steps) * Math.PI) / 180;
      this.points.push([cx + r * Math.cos(angle), cy + ry * Math.sin(angle)]);
    }
    return this;
  }

  /** A rounded corner at (x, y), entered from the previous point and left towards (nx, ny). */
  corner(x: number, y: number, nx: number, ny: number, radius: number): this {
    const previous = this.points.at(-1) ?? [x, y];
    const inX = x - previous[0];
    const inY = y - previous[1];
    const outX = nx - x;
    const outY = ny - y;
    const inLength = Math.hypot(inX, inY) || 1;
    const outLength = Math.hypot(outX, outY) || 1;
    const r = Math.min(radius, inLength / 2, outLength / 2);
    const start: Point = [x - (inX / inLength) * r, y - (inY / inLength) * r];
    const end: Point = [x + (outX / outLength) * r, y + (outY / outLength) * r];
    for (let index = 0; index <= 6; index += 1) {
      const t = index / 6;
      const a = (1 - t) * (1 - t);
      const b = 2 * (1 - t) * t;
      const c = t * t;
      this.points.push([a * start[0] + b * x + c * end[0], a * start[1] + b * y + c * end[1]]);
    }
    return this;
  }
}

/** A polygon with every corner rounded by `radius`. */
export function roundedPolygon(corners: ReadonlyArray<Point>, radius: number): Outline {
  const pen = new Pen();
  const count = corners.length;
  const last = corners[count - 1]!;
  const first = corners[0]!;
  pen.to((last[0] + first[0]) / 2, (last[1] + first[1]) / 2);
  for (let index = 0; index < count; index += 1) {
    const corner = corners[index]!;
    const next = corners[(index + 1) % count]!;
    pen.corner(corner[0], corner[1], (corner[0] + next[0]) / 2, (corner[1] + next[1]) / 2, radius);
  }
  return pen.points;
}

export function rotateOutline(outline: Outline, degrees: number, about: Point = [0, 0]): Outline {
  const angle = (degrees * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return outline.map(([x, y]) => {
    const dx = x - about[0];
    const dy = y - about[1];
    return [about[0] + dx * cos - dy * sin, about[1] + dx * sin + dy * cos] as const;
  });
}

const signedArea = (outline: Outline) => {
  let area = 0;
  for (let index = 0; index < outline.length; index += 1) {
    const [x1, y1] = outline[index]!;
    const [x2, y2] = outline[(index + 1) % outline.length]!;
    area += x1 * y2 - x2 * y1;
  }
  return area / 2;
};

const centroid = (outline: Outline): Point => {
  let x = 0;
  let y = 0;
  for (const point of outline) {
    x += point[0];
    y += point[1];
  }
  return [x / outline.length, y / outline.length];
};

/**
 * Resamples a closed outline to `count` points spaced evenly along its length, clockwise on
 * screen, starting from the point straight above its centre.
 */
export function resampleOutline(input: Outline, count = OUTLINE_POINTS): Array<Point> {
  const outline = signedArea(input) < 0 ? [...input].reverse() : [...input];
  const [cx, cy] = centroid(outline);
  let start = 0;
  let best = Infinity;
  outline.forEach(([x, y], index) => {
    const score = Math.abs(x - cx) - (cy - y) * 0.01;
    if (y < cy && score < best) {
      best = score;
      start = index;
    }
  });
  const ordered = [...outline.slice(start), ...outline.slice(0, start)];
  const lengths = [0];
  for (let index = 1; index <= ordered.length; index += 1) {
    const [x1, y1] = ordered[index - 1]!;
    const [x2, y2] = ordered[index % ordered.length]!;
    lengths.push(lengths[index - 1]! + Math.hypot(x2 - x1, y2 - y1));
  }
  const total = lengths.at(-1)!;
  const result: Array<Point> = [];
  let segment = 0;
  for (let index = 0; index < count; index += 1) {
    const target = (total * index) / count;
    while (segment < ordered.length - 1 && lengths[segment + 1]! < target) segment += 1;
    const [x1, y1] = ordered[segment]!;
    const [x2, y2] = ordered[(segment + 1) % ordered.length]!;
    const span = lengths[segment + 1]! - lengths[segment]! || 1;
    const t = (target - lengths[segment]!) / span;
    result.push([x1 + (x2 - x1) * t, y1 + (y2 - y1) * t]);
  }
  return result;
}

/** The cyclic shift of `to` that sits closest to `from`, so a morph does not twist. */
export function alignOutline(from: Outline, to: Outline): Array<Point> {
  const count = from.length;
  let bestShift = 0;
  let bestCost = Infinity;
  for (let shift = -Math.floor(count / 4); shift <= Math.floor(count / 4); shift += 1) {
    let cost = 0;
    for (let index = 0; index < count; index += 1) {
      const a = from[index]!;
      const b = to[(index + shift + count) % count]!;
      cost += (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
    }
    if (cost < bestCost) {
      bestCost = cost;
      bestShift = shift;
    }
  }
  return to.map((_, index) => to[(index + bestShift + count) % count]!);
}

export function mixOutlines(from: Outline, to: Outline, t: number): Array<Point> {
  return from.map(([x, y], index) => {
    const target = to[index]!;
    return [x + (target[0] - x) * t, y + (target[1] - y) * t] as const;
  });
}

const fixed = (value: number) => {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
};

export const num = fixed;

/** A smooth closed path through the points (Catmull-Rom turned into cubic Béziers). */
export function smoothClosedPath(points: Outline, tension = 1): string {
  const count = points.length;
  if (count === 0) return "";
  const first = points[0]!;
  let d = `M${fixed(first[0])} ${fixed(first[1])}`;
  for (let index = 0; index < count; index += 1) {
    const p0 = points[(index - 1 + count) % count]!;
    const p1 = points[index]!;
    const p2 = points[(index + 1) % count]!;
    const p3 = points[(index + 2) % count]!;
    const c1x = p1[0] + ((p2[0] - p0[0]) / 6) * tension;
    const c1y = p1[1] + ((p2[1] - p0[1]) / 6) * tension;
    const c2x = p2[0] - ((p3[0] - p1[0]) / 6) * tension;
    const c2y = p2[1] - ((p3[1] - p1[1]) / 6) * tension;
    d += `C${fixed(c1x)} ${fixed(c1y)} ${fixed(c2x)} ${fixed(c2y)} ${fixed(p2[0])} ${fixed(p2[1])}`;
  }
  return `${d}Z`;
}
