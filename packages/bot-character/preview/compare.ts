// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A dev script run with plain node, outside any Effect runtime.
// Measures the new and old engines' idle Lumi pixel by pixel, from a preview built with --old.
// Both drawings are rasterised in the browser at 4x. The script reads the body outline, the body
// colour and each eye's centre, area and angle from the pixels, never from either engine's data.
// It writes <mode>-side-by-side.png, <mode>-overlay.png and metrics.json, and exits 1 when a bound fails.
// Usage: node preview/compare.ts <preview.html> <out dir>
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { chromium, type Page } from "playwright";

const [input, outArg] = process.argv.slice(2);
if (!input || !outArg) throw new Error("usage: node preview/compare.ts <preview.html> <out dir>");
const url = NodeURL.pathToFileURL(NodePath.resolve(input)).href;
const out = NodePath.resolve(outArg);
NodeFS.mkdirSync(out, { recursive: true });

const SIZES = [160, 56, 32, 24] as const;
const SCALE = 4;
// The acceptance bounds: outline in CSS px; eye centre as a share of the body diameter.
const BOUNDS = { outlinePx: 2, eyeCentre: 0.05, eyeArea: 0.05, eyeAngle: 0.05, deltaE: 2 };

interface Eye {
  readonly x: number;
  readonly y: number;
  readonly area: number;
  readonly angle: number;
}
interface Measure {
  readonly centre: readonly [number, number];
  readonly diameter: number;
  readonly radii: ReadonlyArray<number>;
  readonly color: readonly [number, number, number];
  readonly eyes: ReadonlyArray<Eye>;
}

interface Row {
  readonly mode: string;
  readonly size: number;
  readonly outlinePx: number;
  readonly deltaE: number;
  readonly eyes: ReadonlyArray<{
    centre: number;
    centrePx: number;
    area: number;
    angle: number;
    angleDeg: number;
  }>;
  readonly old: Measure;
  readonly fresh: Measure;
  readonly pass: boolean;
}

const rows: Array<Row> = [];
const browser = await chromium.launch();
try {
  for (const mode of ["reduce", "no-preference"] as const) {
    const context = await browser.newContext({
      reducedMotion: mode,
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    await page.goto(url);
    // Long enough for the new engine's arrival beat to settle and the old one to idle.
    await page.waitForTimeout(3000);
    const images = await measureAll(page, mode);
    for (const [name, data] of Object.entries(images)) {
      NodeFS.writeFileSync(
        NodePath.join(out, `${mode}-${name}.png`),
        Buffer.from(data.split(",")[1]!, "base64"),
      );
    }
    await context.close();
  }
} finally {
  await browser.close();
}

NodeFS.writeFileSync(NodePath.join(out, "metrics.json"), JSON.stringify(rows, null, 2));
const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
for (const row of rows) {
  const eyes = row.eyes
    .map(
      (eye, index) =>
        `eye${index} centre ${pct(eye.centre)} (${eye.centrePx.toFixed(2)}px) area ${pct(eye.area)} angle ${pct(eye.angle)} (${eye.angleDeg.toFixed(2)}°)`,
    )
    .join("; ");
  console.log(
    `${row.pass ? "PASS" : "FAIL"} ${row.mode} ${row.size}px: outline ${row.outlinePx.toFixed(2)}px, ΔE00 ${row.deltaE.toFixed(2)}; ${eyes}`,
  );
}
console.log(out);
if (rows.some((row) => !row.pass)) process.exitCode = 1;

async function measureAll(
  page: Page,
  mode: string,
): Promise<{ "side-by-side": string; overlay: string }> {
  const result = await page.evaluate(
    async ({ sizes, scale }) => {
      const rowsOf = document.querySelectorAll(".row");
      const freshHosts = [...rowsOf[0]!.querySelectorAll<HTMLElement>(".host")];
      const oldHosts = [...rowsOf[1]!.querySelectorAll<HTMLElement>(".host")];

      // Draws a host's SVG alone on a transparent canvas, so holes stay holes.
      const raster = async (host: HTMLElement) => {
        const svg = host.querySelector("svg")!;
        const hostBox = host.getBoundingClientRect();
        const box = svg.getBoundingClientRect();
        const clone = svg.cloneNode(true) as SVGSVGElement;
        clone.setAttribute("width", String(box.width * scale));
        clone.setAttribute("height", String(box.height * scale));
        const text = new XMLSerializer().serializeToString(clone);
        const image = new Image();
        image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(hostBox.width * scale);
        canvas.height = Math.round(hostBox.height * scale);
        const context = canvas.getContext("2d")!;
        context.drawImage(
          image,
          (box.left - hostBox.left) * scale,
          (box.top - hostBox.top) * scale,
        );
        return { canvas, data: context.getImageData(0, 0, canvas.width, canvas.height) };
      };

      const analyse = (image: ImageData, origin?: readonly [number, number]) => {
        const { width: w, height: h, data } = image;
        const n = w * h;
        const alpha = new Float32Array(n);
        for (let i = 0; i < n; i += 1) alpha[i] = data[i * 4 + 3]! / 255;
        // Body colour: the median of opaque pixels that are not near white.
        const channels: Array<Array<number>> = [[], [], []];
        for (let i = 0; i < n; i += 1) {
          const [r, g, b] = [data[i * 4]!, data[i * 4 + 1]!, data[i * 4 + 2]!];
          if (data[i * 4 + 3] === 255 && Math.min(r, g, b) < 200) {
            channels[0]!.push(r);
            channels[1]!.push(g);
            channels[2]!.push(b);
          }
        }
        const median = (values: Array<number>) =>
          values.sort((a, b) => a - b)[values.length >> 1] ?? 0;
        const color = channels.map(median) as [number, number, number];
        // Outside: transparent pixels reachable from the border. Anything else is the body or a hole.
        const outside = new Uint8Array(n);
        const stack: Array<number> = [];
        for (let x = 0; x < w; x += 1) stack.push(x, (h - 1) * w + x);
        for (let y = 0; y < h; y += 1) stack.push(y * w, y * w + w - 1);
        while (stack.length > 0) {
          const i = stack.pop()!;
          if (outside[i] || alpha[i]! >= 0.5) continue;
          outside[i] = 1;
          const x = i % w;
          if (x > 0) stack.push(i - 1);
          if (x < w - 1) stack.push(i + 1);
          if (i >= w) stack.push(i - w);
          if (i < n - w) stack.push(i + w);
        }
        // Eye coverage: a hole counts fully; an opaque pixel counts by how far it moved towards white.
        const white = [255, 255, 255];
        const span = white.reduce((sum, value, index) => sum + (value - color[index]!) ** 2, 0);
        const eye = new Float32Array(n);
        for (let i = 0; i < n; i += 1) {
          if (outside[i]) continue;
          let t = 0;
          for (let c = 0; c < 3; c += 1)
            t += (data[i * 4 + c]! - color[c]!) * (white[c]! - color[c]!);
          eye[i] = Math.min(1, Math.max(0, 1 - alpha[i]! + alpha[i]! * (t / span)));
        }
        // The silhouette: alpha, with holes and their anti-aliased rims filled.
        const filled = Float32Array.from(alpha);
        for (let i = 0; i < n; i += 1) {
          if (outside[i] || alpha[i]! >= 0.5) continue;
          const x = i % w;
          const y = (i / w) | 0;
          for (let dy = -2; dy <= 2; dy += 1) {
            for (let dx = -2; dx <= 2; dx += 1) {
              const j = (y + dy) * w + (x + dx);
              if (x + dx >= 0 && x + dx < w && y + dy >= 0 && y + dy < h && !outside[j])
                filled[j] = 1;
            }
          }
        }
        let mass = 0;
        let sx = 0;
        let sy = 0;
        for (let i = 0; i < n; i += 1) {
          mass += filled[i]!;
          sx += filled[i]! * (i % w);
          sy += filled[i]! * ((i / w) | 0);
        }
        const centre: [number, number] = [sx / mass / scale, sy / mass / scale];
        const diameter = (2 * Math.sqrt(mass / Math.PI)) / scale;
        const [ox, oy] = (origin ?? centre).map((value) => value * scale) as [number, number];
        const sample = (x: number, y: number) => {
          const x0 = Math.floor(x);
          const y0 = Math.floor(y);
          const fx = x - x0;
          const fy = y - y0;
          const at = (px: number, py: number) =>
            px < 0 || py < 0 || px >= w || py >= h ? 0 : filled[py * w + px]!;
          return (
            at(x0, y0) * (1 - fx) * (1 - fy) +
            at(x0 + 1, y0) * fx * (1 - fy) +
            at(x0, y0 + 1) * (1 - fx) * fy +
            at(x0 + 1, y0 + 1) * fx * fy
          );
        };
        // Outline: the outermost 0.5 crossing along 360 rays from the origin.
        const radii: Array<number> = [];
        for (let k = 0; k < 360; k += 1) {
          const angle = (k * Math.PI) / 180;
          let last = 0;
          let previous = sample(ox, oy);
          for (let r = 0.25; r < w; r += 0.25) {
            const value = sample(ox + Math.cos(angle) * r, oy + Math.sin(angle) * r);
            if (previous >= 0.5 && value < 0.5)
              last = r - 0.25 + (0.25 * (previous - 0.5)) / (previous - value);
            previous = value;
          }
          radii.push(last / scale);
        }
        // Eyes: connected regions of eye coverage above one half, measured with weighted moments.
        const seen = new Uint8Array(n);
        const eyes: Array<{
          x: number;
          y: number;
          area: number;
          angle: number;
          length: number;
          width: number;
          hole: number;
        }> = [];
        for (let start = 0; start < n; start += 1) {
          if (seen[start] || eye[start]! <= 0.5) continue;
          const members: Array<number> = [];
          stack.push(start);
          seen[start] = 1;
          while (stack.length > 0) {
            const i = stack.pop()!;
            members.push(i);
            const x = i % w;
            for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
              if (j >= 0 && j < n && !seen[j] && eye[j]! > 0.5) {
                seen[j] = 1;
                stack.push(j);
              }
            }
          }
          if (members.length < 4) continue;
          let x0 = w;
          let y0 = h;
          let x1 = 0;
          let y1 = 0;
          for (const i of members) {
            x0 = Math.min(x0, i % w);
            x1 = Math.max(x1, i % w);
            y0 = Math.min(y0, (i / w) | 0);
            y1 = Math.max(y1, (i / w) | 0);
          }
          let m = 0;
          let mx = 0;
          let my = 0;
          let mxx = 0;
          let myy = 0;
          let mxy = 0;
          for (let y = Math.max(0, y0 - 2); y <= Math.min(h - 1, y1 + 2); y += 1) {
            for (let x = Math.max(0, x0 - 2); x <= Math.min(w - 1, x1 + 2); x += 1) {
              const v = eye[y * w + x]!;
              m += v;
              mx += v * x;
              my += v * y;
              mxx += v * x * x;
              myy += v * y * y;
              mxy += v * x * y;
            }
          }
          const cx = mx / m;
          const cy = my / m;
          const cxx = mxx / m - cx * cx;
          const cyy = myy / m - cy * cy;
          const cxy = mxy / m - cx * cy;
          // Angle of the long axis from vertical, clockwise positive, in degrees.
          const axis = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
          let fromVertical = 90 - (axis * 180) / Math.PI;
          if (fromVertical > 90) fromVertical -= 180;
          // Long and short axis lengths of a rectangle with the same second moments.
          const mean = (cxx + cyy) / 2;
          const spread = Math.hypot((cxx - cyy) / 2, cxy);
          let clear = 0;
          for (const i of members) clear += 1 - alpha[i]!;
          eyes.push({
            x: cx / scale,
            y: cy / scale,
            area: m / scale / scale,
            angle: -fromVertical,
            length: Math.sqrt(12 * (mean + spread)) / scale,
            width: Math.sqrt(12 * Math.max(0, mean - spread)) / scale,
            hole: clear / members.length,
          });
        }
        eyes.sort((a, b) => a.x - b.x);
        return { centre, diameter, radii, color, eyes };
      };

      // Each drawing shows at 2x. The side-by-side sheet puts old above new, on a light and a dark
      // page, where the eye holes show the page; the overlay sheet stacks both at half opacity with
      // the measured outlines and eye axes.
      const cell = 160 * 2;
      const label = 40;
      const canvasOf = (rows: number) => {
        const canvas = document.createElement("canvas");
        canvas.width = cell * sizes.length + 120;
        canvas.height = cell * rows + label;
        const context = canvas.getContext("2d")!;
        context.fillStyle = "#fff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.font = "22px sans-serif";
        return { canvas, context };
      };
      const side = canvasOf(4);
      const overlay = canvasOf(1);
      const rowNames = ["旧 · 浅色", "新 · 浅色", "旧 · 深色", "新 · 深色"];
      side.context.fillStyle = "#1e1e1e";
      side.context.fillRect(0, label + cell * 2, side.canvas.width, cell * 2);
      rowNames.forEach((name, row) => {
        side.context.fillStyle = row < 2 ? "#333" : "#ddd";
        side.context.fillText(name, 8, label + cell * row + cell / 2);
      });
      overlay.context.fillStyle = "#333";
      overlay.context.fillText("红线旧，绿线新", 8, label + cell / 2);

      type Measure = ReturnType<typeof analyse>;
      const measures: Array<{ size: number; old: Measure; fresh: Measure }> = [];
      for (const [index, size] of sizes.entries()) {
        const old = await raster(oldHosts[index]!);
        const fresh = await raster(freshHosts[index]!);
        const oldMeasure = analyse(old.data);
        // Measure the new outline from the old centre, so an offset shows up as outline error.
        const freshMeasure = analyse(fresh.data, oldMeasure.centre);
        measures.push({ size, old: oldMeasure, fresh: freshMeasure });
        const draw = size * 2;
        const left = 120 + index * cell + (cell - draw) / 2;
        const inset = label + (cell - draw) / 2;
        for (const sheet of [side, overlay]) {
          sheet.context.fillStyle = "#333";
          sheet.context.fillText(`${size}px`, 120 + index * cell + 12, 28);
        }
        [old, fresh, old, fresh].forEach((image, row) => {
          side.context.drawImage(image.canvas, left, inset + cell * row, draw, draw);
        });
        const ink = overlay.context;
        ink.globalAlpha = 0.5;
        ink.drawImage(old.canvas, left, inset, draw, draw);
        ink.drawImage(fresh.canvas, left, inset, draw, draw);
        ink.globalAlpha = 1;
        const trace = (measure: Measure, origin: readonly [number, number], color: string) => {
          ink.strokeStyle = color;
          ink.lineWidth = 1.5;
          ink.beginPath();
          measure.radii.forEach((r, k) => {
            const a = (k * Math.PI) / 180;
            const x = left + (origin[0] + Math.cos(a) * r) * 2;
            const y = inset + (origin[1] + Math.sin(a) * r) * 2;
            if (k === 0) ink.moveTo(x, y);
            else ink.lineTo(x, y);
          });
          ink.closePath();
          ink.stroke();
          for (const eye of measure.eyes) {
            const a = ((eye.angle - 90) * Math.PI) / 180;
            const length = eye.length;
            const x = left + eye.x * 2;
            const y = inset + eye.y * 2;
            ink.beginPath();
            ink.moveTo(x - Math.cos(a) * length, y - Math.sin(a) * length);
            ink.lineTo(x + Math.cos(a) * length, y + Math.sin(a) * length);
            ink.stroke();
          }
        };
        trace(oldMeasure, oldMeasure.centre, "#e0245e");
        trace(freshMeasure, oldMeasure.centre, "#0a7d32");
      }
      return {
        measures,
        sideBySide: side.canvas.toDataURL("image/png"),
        overlay: overlay.canvas.toDataURL("image/png"),
      };
    },
    { sizes: [...SIZES], scale: SCALE },
  );

  for (const { size, old, fresh } of result.measures) {
    const outlinePx = Math.max(...old.radii.map((r, k) => Math.abs(r - fresh.radii[k]!)));
    const deltaE = deltaE2000(old.color, fresh.color);
    const eyes = old.eyes.map((eye, index) => {
      const other = fresh.eyes[index];
      if (!other)
        return {
          centre: Infinity,
          centrePx: Infinity,
          area: Infinity,
          angle: Infinity,
          angleDeg: Infinity,
        };
      const centrePx = Math.hypot(other.x - eye.x, other.y - eye.y);
      return {
        centre: centrePx / old.diameter,
        centrePx,
        area: Math.abs(other.area / eye.area - 1),
        angle: Math.abs(other.angle - eye.angle) / Math.max(Math.abs(eye.angle), 1),
        angleDeg: other.angle - eye.angle,
      };
    });
    const pass =
      outlinePx <= BOUNDS.outlinePx &&
      deltaE < BOUNDS.deltaE &&
      fresh.eyes.length === old.eyes.length &&
      eyes.every(
        (eye) =>
          eye.centre <= BOUNDS.eyeCentre &&
          eye.area <= BOUNDS.eyeArea &&
          eye.angle <= BOUNDS.eyeAngle,
      );
    rows.push({
      mode,
      size,
      outlinePx,
      deltaE,
      eyes,
      old: summary(old),
      fresh: summary(fresh),
      pass,
    });
  }
  return { "side-by-side": result.sideBySide, overlay: result.overlay };
}

function summary(measure: Measure): Measure {
  return { ...measure, radii: [] };
}

// CIEDE2000 between two sRGB colours.
function deltaE2000(a: readonly [number, number, number], b: readonly [number, number, number]) {
  const [l1, a1, b1] = lab(a);
  const [l2, a2, b2] = lab(b);
  const rad = Math.PI / 180;
  const c1 = Math.hypot(a1, b1);
  const c2 = Math.hypot(a2, b2);
  const cm = (c1 + c2) / 2;
  const g = 0.5 * (1 - Math.sqrt(cm ** 7 / (cm ** 7 + 25 ** 7)));
  const ap1 = a1 * (1 + g);
  const ap2 = a2 * (1 + g);
  const cp1 = Math.hypot(ap1, b1);
  const cp2 = Math.hypot(ap2, b2);
  const hue = (x: number, y: number) => {
    const h = Math.atan2(y, x) / rad;
    return h < 0 ? h + 360 : h;
  };
  const hp1 = hue(ap1, b1);
  const hp2 = hue(ap2, b2);
  const dl = l2 - l1;
  const dc = cp2 - cp1;
  let dh = hp2 - hp1;
  if (cp1 * cp2 === 0) dh = 0;
  else if (dh > 180) dh -= 360;
  else if (dh < -180) dh += 360;
  const dH = 2 * Math.sqrt(cp1 * cp2) * Math.sin((dh / 2) * rad);
  const lm = (l1 + l2) / 2;
  const cpm = (cp1 + cp2) / 2;
  let hm = hp1 + hp2;
  if (cp1 * cp2 !== 0)
    hm =
      Math.abs(hp1 - hp2) > 180
        ? (hp1 + hp2 + (hp1 + hp2 < 360 ? 360 : -360)) / 2
        : (hp1 + hp2) / 2;
  const t =
    1 -
    0.17 * Math.cos((hm - 30) * rad) +
    0.24 * Math.cos(2 * hm * rad) +
    0.32 * Math.cos((3 * hm + 6) * rad) -
    0.2 * Math.cos((4 * hm - 63) * rad);
  const sl = 1 + (0.015 * (lm - 50) ** 2) / Math.sqrt(20 + (lm - 50) ** 2);
  const sc = 1 + 0.045 * cpm;
  const sh = 1 + 0.015 * cpm * t;
  const rt =
    -2 *
    Math.sqrt(cpm ** 7 / (cpm ** 7 + 25 ** 7)) *
    Math.sin(60 * Math.exp(-(((hm - 275) / 25) ** 2)) * rad);
  return Math.sqrt((dl / sl) ** 2 + (dc / sc) ** 2 + (dH / sh) ** 2 + rt * (dc / sc) * (dH / sh));
}

function lab([r, g, b]: readonly [number, number, number]) {
  const linear = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [lr, lg, lb] = [linear(r), linear(g), linear(b)];
  const x = (0.4124 * lr + 0.3576 * lg + 0.1805 * lb) / 0.95047;
  const y = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
  const z = (0.0193 * lr + 0.1192 * lg + 0.9505 * lb) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))] as const;
}
