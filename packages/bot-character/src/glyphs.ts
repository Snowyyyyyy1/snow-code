import { num, Pen, roundedPolygon, rotateOutline } from "./geometry.ts";
import { type GlyphFrame, registerGlyph } from "./glyphRegistry.ts";
import { wave } from "./math.ts";
import type { SceneNode } from "./scene.ts";
import type { Point } from "./types.ts";

// The ten work glyphs. Each is drawn to read at 32px: a silhouette that differs from the body,
// plus at most two or three marks in the paper and ink tones. Eyes are holes that show the page,
// so whatever lies under an eye seat is painted in shade, never paper, or the eyes vanish.

const path = (key: string, d: string, attrs: Record<string, string | number>): SceneNode => ({
  key,
  tag: "path",
  attrs: { d, ...attrs },
});

const circle = (
  key: string,
  cx: number,
  cy: number,
  r: number,
  attrs: Record<string, string | number>,
): SceneNode => ({
  key,
  tag: "circle",
  attrs: { cx: num(cx), cy: num(cy), r: num(Math.max(0, r)), ...attrs },
});

const polygon = (points: ReadonlyArray<Point>) =>
  `M${points.map(([x, y]) => `${num(x)} ${num(y)}`).join("L")}Z`;

const group = (key: string, transform: string, children: ReadonlyArray<SceneNode>): SceneNode => ({
  key,
  tag: "g",
  attrs: { transform },
  children,
});

/** Line weight in body units: thicker at small sizes so the marks survive downscaling. */
const weight = ({ detail }: GlyphFrame, full: number) =>
  detail === "full" ? full : detail === "medium" ? full * 1.3 : full * 1.7;

const stroke = (color: string, width: number) => ({
  fill: "none",
  stroke: color,
  "stroke-width": num(width),
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
});

// browsing — a globe whose meridians turn.
const GLOBE_Y = 0.06;
const GLOBE_R = 0.93;
registerGlyph({
  id: "globe",
  label: "Globe",
  outline: new Pen().arc(0, GLOBE_Y, GLOBE_R, -90, 270).points,
  details: (frame) => {
    const { paint, t } = frame;
    const line = stroke(paint.paper, weight(frame, 0.065));
    const spin = t * 1.1;
    const meridian = (key: string, phase: number) => {
      const rx = GLOBE_R * Math.abs(Math.cos(spin + phase)) * 0.96;
      return {
        key,
        tag: "ellipse" as const,
        attrs: { cx: 0, cy: GLOBE_Y, rx: num(rx), ry: num(GLOBE_R * 0.96), ...line },
      };
    };
    const nodes: Array<SceneNode> = [
      path("equator", `M${-GLOBE_R * 0.96} ${GLOBE_Y}H${GLOBE_R * 0.96}`, line),
      meridian("m1", 0),
    ];
    if (frame.detail !== "small") {
      nodes.push(
        meridian("m2", Math.PI / 2.6),
        path("lat1", `M-0.78 -0.36Q0 -0.24 0.78 -0.36`, line),
        path("lat2", `M-0.78 0.48Q0 0.36 0.78 0.48`, line),
      );
    }
    return nodes;
  },
  motion: (t) => ({ rot: wave(t, 3.2, 3), y: wave(t, 1.6, 0.025) }),
});

// searching — a magnifier; the eyes peer through the glass.
const LENS: Point = [-0.2, -0.12];
const LENS_R = 0.66;
const HANDLE_END: Point = [0.8, 0.88];
const HANDLE_HALF = 0.17;
{
  const spread = (Math.asin(HANDLE_HALF / LENS_R) * 180) / Math.PI;
  const pen = new Pen().arc(LENS[0], LENS[1], LENS_R, 45 + spread, 405 - spread);
  pen.to(HANDLE_END[0] + HANDLE_HALF * Math.SQRT1_2, HANDLE_END[1] - HANDLE_HALF * Math.SQRT1_2);
  pen.arc(HANDLE_END[0], HANDLE_END[1], HANDLE_HALF, -45, 135);
  registerGlyph({
    id: "magnifier",
    label: "Magnifier",
    outline: pen.points,
    eyes: { x: LENS[0], y: LENS[1] + 0.02, scale: 0.6 },
    eyesFrom: "medium",
    details: (frame) => [
      circle("glass", LENS[0], LENS[1], LENS_R * 0.7, { fill: frame.paint.shade }),
      ...(frame.detail === "full"
        ? [path("glint", `M-0.56 -0.3Q-0.5 -0.52 -0.3 -0.58`, stroke(frame.paint.light, 0.06))]
        : []),
    ],
    motion: (t) => ({ x: wave(t, 1.8, 0.09), y: wave(t, 1.8, 0.05, 0.25), rot: wave(t, 1.8, 6) }),
  });
}

// reading — an open book; the line being read darkens, line after line.
{
  const cover: ReadonlyArray<Point> = [
    [-1.0, -0.5],
    [-0.52, -0.62],
    [0, -0.44],
    [0.52, -0.62],
    [1.0, -0.5],
    [1.0, 0.66],
    [0.5, 0.58],
    [0, 0.8],
    [-0.5, 0.58],
    [-1.0, 0.66],
  ];
  const leftPage: ReadonlyArray<Point> = [
    [-0.88, -0.4],
    [-0.5, -0.5],
    [-0.07, -0.34],
    [-0.07, 0.63],
    [-0.5, 0.46],
    [-0.88, 0.54],
  ];
  const rightPage = leftPage.map(([x, y]) => [-x, y] as const);
  const rows = [-0.18, 0.03, 0.24];
  registerGlyph({
    id: "book",
    label: "Book",
    outline: roundedPolygon(cover, 0.1),
    details: (frame) => {
      const { paint, t } = frame;
      const nodes: Array<SceneNode> = [
        path("left", polygon(leftPage), { fill: paint.paper }),
        path("right", polygon(rightPage), { fill: paint.paper }),
      ];
      if (frame.detail === "small") return nodes;
      const reading = Math.floor(t / 0.45) % (rows.length * 2);
      rows.forEach((y, row) => {
        for (const side of [-1, 1] as const) {
          const index = (side < 0 ? 0 : rows.length) + row;
          const x0 = side < 0 ? -0.74 : 0.2;
          const x1 = side < 0 ? -0.2 : 0.74;
          nodes.push(
            path(`row${index}`, `M${num(x0)} ${num(y)}H${num(x1)}`, {
              ...stroke(index === reading ? paint.ink : paint.shade, weight(frame, 0.06)),
              opacity: index === reading ? 0.9 : 0.55,
            }),
          );
        }
      });
      return nodes;
    },
    motion: (t) => ({ rot: wave(t, 2.6, 2), stretch: wave(t, 1.3, 0.015) }),
  });
}

// viewing — a picture: hills and a sun inside a frame.
registerGlyph({
  id: "picture",
  label: "Picture",
  outline: roundedPolygon(
    [
      [-0.98, -0.6],
      [0.98, -0.6],
      [0.98, 0.8],
      [-0.98, 0.8],
    ],
    0.18,
  ),
  details: (frame) => {
    const { paint, t } = frame;
    return [
      path(
        "mat",
        polygon([
          [-0.82, -0.45],
          [0.82, -0.45],
          [0.82, 0.65],
          [-0.82, 0.65],
        ]),
        { fill: paint.paper },
      ),
      path(
        "hills",
        polygon([
          [-0.82, 0.65],
          [-0.82, 0.42],
          [-0.32, 0.02],
          [0.08, 0.36],
          [0.36, 0.14],
          [0.82, 0.5],
          [0.82, 0.65],
        ]),
        { fill: paint.body },
      ),
      circle("sun", 0.42, -0.16 + wave(t, 2.4, 0.03), 0.15, { fill: paint.shade }),
    ];
  },
  motion: (t) => ({ rot: wave(t, 3, 2.5), y: wave(t, 1.5, 0.02) }),
});

// editing — a pencil that scribbles.
{
  const PENCIL_TILT = -35;
  const about: Point = [0, 0.06];
  const body: ReadonlyArray<Point> = [
    [-1.15, 0.06],
    [-0.6, -0.21],
    [1.02, -0.21],
    [1.02, 0.33],
    [-0.6, 0.33],
  ];
  registerGlyph({
    id: "pencil",
    label: "Pencil",
    outline: rotateOutline(roundedPolygon(body, 0.09), PENCIL_TILT, about),
    details: (frame) => {
      const { paint } = frame;
      const parts: Array<SceneNode> = [
        path(
          "wood",
          polygon([
            [-1.08, 0.06],
            [-0.6, -0.19],
            [-0.6, 0.31],
          ]),
          { fill: paint.paper },
        ),
        path(
          "lead",
          polygon([
            [-1.13, 0.06],
            [-0.92, -0.05],
            [-0.92, 0.17],
          ]),
          { fill: paint.ink },
        ),
        path(
          "band",
          polygon([
            [0.56, -0.21],
            [0.74, -0.21],
            [0.74, 0.33],
            [0.56, 0.33],
          ]),
          { fill: paint.light },
        ),
      ];
      if (frame.detail !== "small") {
        parts.push(path("stripe", "M-0.5 0.06H0.5", stroke(paint.shade, weight(frame, 0.05))));
      }
      return [group("pencil", `rotate(${PENCIL_TILT} ${about[0]} ${about[1]})`, parts)];
    },
    motion: (t) => ({ x: wave(t, 0.5, 0.05), y: wave(t, 0.25, 0.025), rot: wave(t, 0.5, 4, 0.25) }),
  });
}

// testing — a flask; bubbles rise through the liquid the eyes sit in.
{
  const flask: ReadonlyArray<Point> = [
    [-0.34, -0.9],
    [0.34, -0.9],
    [0.34, -0.76],
    [0.22, -0.72],
    [0.22, -0.28],
    [0.94, 0.86],
    [-0.94, 0.86],
    [-0.22, -0.28],
    [-0.22, -0.72],
    [-0.34, -0.76],
  ];
  const SURFACE = 0.18;
  const halfWidthAt = (y: number) => 0.22 + ((y + 0.28) / 1.14) * 0.72 - 0.09;
  registerGlyph({
    id: "flask",
    label: "Flask",
    outline: roundedPolygon(flask, 0.1),
    eyes: { x: 0, y: 0.52, scale: 0.7 },
    eyesFrom: "medium",
    details: (frame) => {
      const { paint, t } = frame;
      const tilt = wave(t, 1.2, 0.05);
      const left = -halfWidthAt(SURFACE);
      const right = halfWidthAt(SURFACE);
      const nodes: Array<SceneNode> = [
        path(
          "liquid",
          `M${num(left)} ${num(SURFACE - tilt)}Q0 ${num(SURFACE + wave(t, 0.6, 0.05))} ${num(right)} ${num(SURFACE + tilt)}L0.8 0.77L-0.8 0.77Z`,
          { fill: paint.shade },
        ),
      ];
      if (frame.detail !== "small") {
        [0, 0.33, 0.66].forEach((offset, index) => {
          const rise = (t / 1.4 + offset) % 1;
          nodes.push(
            circle(
              `bubble${index}`,
              -0.3 + index * 0.28,
              0.72 - rise * 0.5,
              0.045 + index * 0.012,
              {
                fill: paint.light,
                opacity: rise < 0.85 ? 1 : (1 - rise) / 0.15,
              },
            ),
          );
        });
      }
      return nodes;
    },
    motion: (t) => ({ rot: wave(t, 1.2, 4), y: wave(t, 0.6, 0.015) }),
  });
}

// building — a hammer that strikes, lands and rebounds.
{
  // A tapered peen on the left and a flat face on the right, so it never reads as a T.
  const hammer: ReadonlyArray<Point> = [
    [-0.95, -0.7],
    [-0.55, -0.92],
    [0.75, -0.92],
    [0.75, -0.38],
    [0.16, -0.38],
    [0.16, 0.98],
    [-0.16, 0.98],
    [-0.16, -0.38],
    [-0.55, -0.4],
    [-0.95, -0.58],
  ];
  const HAMMER_TILT = 16;
  const grip: Point = [0, 0.98];
  const STRIKE = 1.05;
  registerGlyph({
    id: "hammer",
    label: "Hammer",
    outline: rotateOutline(roundedPolygon(hammer, 0.08), HAMMER_TILT, grip),
    eyes: { x: 0.12, y: -0.62, scale: 0.42 },
    eyesFrom: "full",
    details: (frame) => [
      group("hammer", `rotate(${HAMMER_TILT} ${grip[0]} ${grip[1]})`, [
        path(
          "grip",
          polygon([
            [-0.16, 0.42],
            [0.16, 0.42],
            [0.16, 0.98],
            [-0.16, 0.98],
          ]),
          { fill: frame.paint.shade },
        ),
        path("face", "M0.6 -0.84V-0.46", stroke(frame.paint.paper, weight(frame, 0.07))),
      ]),
    ],
    motion: (t) => {
      const phase = (t % STRIKE) / STRIKE;
      // Wind up slowly, strike fast, rest on the anvil; the spring adds the rebound.
      if (phase < 0.6) {
        const raise = phase / 0.6;
        return { rot: -24 * Math.sin((raise * Math.PI) / 2), stretch: 0.03 * raise };
      }
      if (phase < 0.7) {
        const fall = (phase - 0.6) / 0.1;
        return { rot: -24 + 34 * fall * fall, stretch: 0.03 - 0.13 * fall };
      }
      return { rot: 10 * (1 - (phase - 0.7) / 0.3), stretch: -0.1 * (1 - (phase - 0.7) / 0.3) };
    },
  });
}

// committing — a commit on its line; a change slides along the line into it.
{
  const cy = 0.06;
  const r = 0.56;
  const half = 0.15;
  const spread = (Math.asin(half / r) * 180) / Math.PI;
  const end = 1.02 - half;
  const pen = new Pen()
    .arc(0, cy, r, spread, 180 - spread)
    .to(-end, cy + half)
    .arc(-end, cy, half, 90, 270)
    .to(-r * Math.cos((spread * Math.PI) / 180), cy - half)
    .arc(0, cy, r, 180 + spread, 360 - spread)
    .to(end, cy - half)
    .arc(end, cy, half, -90, 90);
  registerGlyph({
    id: "commit",
    label: "Commit",
    outline: pen.points,
    eyes: { x: 0, y: cy + 0.02, scale: 0.6 },
    eyesFrom: "full",
    details: (frame) => {
      const { paint, t } = frame;
      const travel = (t / 1.3) % 1;
      const nodes: Array<SceneNode> = [circle("hole", 0, cy, 0.3, { fill: paint.shade })];
      if (frame.detail !== "small") {
        nodes.push(
          circle("change", -0.92 + travel * 0.5, cy, 0.07, {
            fill: paint.paper,
            opacity: travel < 0.8 ? 1 : (1 - travel) / 0.2,
          }),
        );
      }
      return nodes;
    },
    motion: (t) => {
      const beat = (t / 1.3) % 1;
      return { stretch: beat > 0.82 ? 0.05 * Math.sin(((beat - 0.82) / 0.18) * Math.PI) : 0 };
    },
  });
}

// operating — a phone; the eyes are on its screen and a tap ripples out.
registerGlyph({
  id: "device",
  label: "Device",
  outline: roundedPolygon(
    [
      [-0.62, -0.86],
      [0.62, -0.86],
      [0.62, 0.98],
      [-0.62, 0.98],
    ],
    0.22,
  ),
  eyes: { x: 0, y: -0.16, scale: 0.68 },
  eyesFrom: "medium",
  details: (frame) => {
    const { paint, t } = frame;
    const tap = (t / 1.2) % 1;
    const nodes: Array<SceneNode> = [
      path(
        "screen",
        polygon([
          [-0.5, -0.72],
          [0.5, -0.72],
          [0.5, 0.72],
          [-0.5, 0.72],
        ]),
        { fill: paint.shade },
      ),
      path("bar", "M-0.14 0.86H0.14", stroke(paint.light, weight(frame, 0.05))),
    ];
    if (frame.detail !== "small") {
      nodes.push(
        circle("ripple", 0.16, 0.38, 0.04 + tap * 0.24, {
          ...stroke(paint.paper, weight(frame, 0.04)),
          opacity: num(Math.max(0, 0.7 * (1 - tap))),
        }),
      );
    }
    return nodes;
  },
  motion: (t) => {
    const tap = (t / 1.2) % 1;
    return { rot: wave(t, 2.4, 2.5), y: tap < 0.12 ? 0.03 * Math.sin((tap / 0.12) * Math.PI) : 0 };
  },
});

// delegating — a paper plane that swoops out and back.
registerGlyph({
  id: "plane",
  label: "Paper plane",
  outline: roundedPolygon(
    [
      [1.0, -0.66],
      [-0.18, 0.94],
      [-0.3, 0.3],
      [-1.0, 0.02],
    ],
    0.07,
  ),
  details: (frame) => [
    path(
      "fold",
      polygon([
        [1.0, -0.66],
        [-0.18, 0.94],
        [-0.3, 0.3],
      ]),
      { fill: frame.paint.shade },
    ),
    path("crease", "M0.96 -0.62L-0.3 0.3", stroke(frame.paint.light, weight(frame, 0.04))),
  ],
  motion: (t) => ({ x: wave(t, 1.8, 0.12), y: wave(t, 0.9, 0.06), rot: wave(t, 1.8, 7, 0.25) }),
});
