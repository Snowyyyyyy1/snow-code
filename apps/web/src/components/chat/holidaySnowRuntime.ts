import { observeResize } from "~/lib/observeResize";

/*
 * Clean-room reconstruction of Google Antigravity v2.38.0's holiday snow overlay.
 * Behavior and constants were recovered from the served UI bundle for local analysis.
 */

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function makeRng(seed = 5): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 1831565813) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function setupCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
): CanvasRenderingContext2D | null {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cssWidth = Math.max(0, width);
  const cssHeight = Math.max(0, height);
  canvas.width = Math.max(1, Math.round(cssWidth * dpr));
  canvas.height = Math.max(1, Math.round(cssHeight * dpr));
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

interface SnowFlake {
  x: number;
  y: number;
  vy: number;
  r: number;
  a: number;
  sw: number;
  ph: number;
  fl: number;
}

interface SnowPuff {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  max: number;
  r: number;
}

interface SnowRidge {
  x: number;
  y: number;
  w: number;
}

interface HolidaySnowPalette {
  flakeRgb: string;
  flakeAlphaScale: number;
  puffRgb: string;
  puffAlphaScale: number;
  driftTopRgba: string;
  driftBottomRgba: string;
  driftStrokeRgba?: string;
}

interface HolidaySnowGeometry {
  canvasTop?: number;
  ridgeY?: number;
}

interface HolidaySnowMountOptions {
  host: HTMLElement;
  canvas: HTMLCanvasElement;
  getTextLength: () => number;
  palette?: HolidaySnowPalette;
  reducedMotion?: boolean;
  geometry?: HolidaySnowGeometry;
}

interface HolidaySnowHandle {
  onTextLength: (length: number) => void;
  puff: (count: number, scale: number) => void;
  setPalette: (palette: HolidaySnowPalette) => void;
  destroy: () => void;
}

class HolidaySnowSimulation {
  random: () => number;
  flakes: SnowFlake[];
  puffs: SnowPuff[];
  width: number;
  height: number;
  ridge: SnowRidge;
  snowDepth: Float32Array;
  ridgeShape: Float32Array;
  ridgeDirty: boolean;
  ridgePath: Path2D | null;
  gradient: CanvasGradient | null;
  gradientCtx: CanvasRenderingContext2D | null;
  gradientPalette: HolidaySnowPalette | null;
  gradientY: number;

  constructor() {
    this.random = makeRng();
    this.flakes = [];
    this.puffs = [];
    this.width = 0;
    this.height = 0;
    this.ridge = { x: 0, y: 0, w: 0 };
    this.snowDepth = new Float32Array(0);
    this.ridgeShape = new Float32Array(0);
    this.ridgeDirty = true;
    this.ridgePath = null;
    this.gradient = null;
    this.gradientCtx = null;
    this.gradientPalette = null;
    this.gradientY = -1;
  }

  spawnFlake(flake: SnowFlake, fromTop: boolean): SnowFlake {
    flake.x = this.random() * this.width;
    flake.y = fromTop ? -(2 + this.random() * 14) : this.random() * Math.max(1, this.ridge.y);
    flake.vy = 13 + this.random() * 16;
    flake.r = 0.6 + this.random();
    flake.a = 0.35 + this.random() * 0.5;
    flake.sw = 0.6 + this.random() * 1.2;
    flake.ph = this.random() * 6.28;
    // Each flake fades in over its own distance so they materialize at scattered
    // heights instead of along one uniform horizontal line at the canvas edge.
    flake.fl = 8 + this.random() * 42;
    return flake;
  }

  edgeFade(index: number): number {
    const length = this.snowDepth.length;
    const distanceToEdge = Math.min(index, length - 1 - index);
    return clamp01((distanceToEdge - 16) / 22);
  }

  resize(width: number, height: number, ridge: SnowRidge): void {
    this.width = width;
    this.height = height;
    this.ridge = ridge;

    const columns = Math.max(2, Math.round(ridge.w));
    if (columns !== this.snowDepth.length) {
      this.snowDepth = new Float32Array(columns);
      this.ridgeShape = new Float32Array(columns);

      for (let i = 0; i < columns; i++) {
        const organicHeight =
          1.6 +
          1.1 * Math.sin(i * 0.045 + 1) +
          0.7 * Math.sin(i * 0.13 + 4) +
          0.4 * Math.sin(i * 0.31);
        this.snowDepth[i] = Math.max(0.3, organicHeight) * this.edgeFade(i);

        const distanceToEdge = Math.min(i, columns - 1 - i);
        let cap = 0;
        if (distanceToEdge < 26) {
          const inset = 26 - distanceToEdge;
          cap = 26 - Math.sqrt(Math.max(0, 676 - inset * inset));
        }
        this.ridgeShape[i] = cap;
      }
    }

    this.ridgeDirty = true;
    if (this.flakes.length === 0 && width > 0 && height > 0) {
      for (let i = 0; i < 34; i++) {
        this.flakes.push(this.spawnFlake({ x: 0, y: 0, vy: 0, r: 0, a: 0, sw: 0, ph: 0, fl: 0 }, false));
      }
    }
  }

  puff(count: number, depthScale: number): void {
    const columns = this.snowDepth.length;
    if (columns <= 24) return;

    for (let i = 0; i < columns; i++) {
      this.snowDepth[i] = this.snowDepth[i]! * depthScale;
    }
    this.ridgeDirty = true;

    for (let i = 0; i < count; i++) {
      const column = 12 + Math.floor(this.random() * (columns - 24));
      this.puffs.push({
        x: this.ridge.x + column,
        y: this.ridge.y + this.ridgeShape[column]! - 2,
        vx: (this.random() - 0.5) * 46,
        vy: -(8 + this.random() * 30),
        life: 0,
        max: 0.7 + this.random() * 0.6,
        r: 0.7 + this.random() * 0.9,
      });
    }
  }

  hasActivePuffs(): boolean {
    return this.puffs.length > 0;
  }

  accumulateFlake(flake: SnowFlake, column: number): void {
    let changed = false;
    for (let offset = -5; offset <= 5; offset++) {
      const index = column + offset;
      if (index < 0 || index >= this.snowDepth.length) continue;
      const maxAtEdge = 5.5 * this.edgeFade(index);
      const added = 0.3 * flake.r * Math.exp(-(offset * offset) / 8);
      const target = Math.min(maxAtEdge, this.snowDepth[index]! + added);
      if (target > this.snowDepth[index]!) {
        this.snowDepth[index] = target;
        changed = true;
      }
    }
    if (changed) this.ridgeDirty = true;
  }

  drawFlakes(
    ctx: CanvasRenderingContext2D,
    timeSeconds: number,
    dt: number,
    palette: HolidaySnowPalette,
  ): void {
    ctx.fillStyle = `rgb(${palette.flakeRgb})`;
    for (const flake of this.flakes) {
      const previousY = flake.y;
      flake.y += flake.vy * dt;
      flake.x += Math.sin(timeSeconds * flake.sw + flake.ph) * 7 * dt;

      const column = Math.round(flake.x - this.ridge.x);
      if (column > 8 && column < this.snowDepth.length - 8) {
        const surfaceY = this.ridge.y + this.ridgeShape[column]! - this.snowDepth[column]!;
        if (previousY < surfaceY && flake.y >= surfaceY) {
          this.accumulateFlake(flake, column);
          this.spawnFlake(flake, true);
          continue;
        }
      }

      if (flake.y > this.height + 4) this.spawnFlake(flake, true);

      const fadeT = clamp01(flake.y / flake.fl);
      const fadeIn = fadeT * fadeT * (3 - 2 * fadeT);
      let alpha = flake.a * palette.flakeAlphaScale * fadeIn;
      if (flake.y > this.ridge.y + 4) {
        alpha *= clamp01(1 - (flake.y - (this.ridge.y + 4)) / 18);
      }
      if (alpha <= 0.01) continue;

      ctx.globalAlpha = clamp01(alpha);
      ctx.beginPath();
      ctx.arc(flake.x, flake.y, flake.r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  drawPuffs(ctx: CanvasRenderingContext2D, dt: number, palette: HolidaySnowPalette): void {
    if (this.puffs.length === 0) return;
    ctx.fillStyle = `rgb(${palette.puffRgb})`;

    for (let i = this.puffs.length - 1; i >= 0; i--) {
      const puff = this.puffs[i]!;
      puff.life += dt;
      if (puff.life > puff.max) {
        this.puffs.splice(i, 1);
        continue;
      }
      puff.vy += 70 * dt;
      puff.x += puff.vx * dt;
      puff.y += puff.vy * dt;
      ctx.globalAlpha = clamp01(palette.puffAlphaScale * (1 - puff.life / puff.max));
      ctx.beginPath();
      ctx.arc(puff.x, puff.y, puff.r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  buildRidgePath(): Path2D {
    const columns = this.snowDepth.length;
    const path = new Path2D();
    path.moveTo(this.ridge.x + 16, this.ridge.y + this.ridgeShape[16]! + 0.6);

    for (let i = 16; i < columns - 16; i++) {
      path.lineTo(this.ridge.x + i, this.ridge.y + this.ridgeShape[i]! - this.snowDepth[i]!);
    }
    for (let i = columns - 16 - 1; i >= 16; i--) {
      path.lineTo(this.ridge.x + i, this.ridge.y + this.ridgeShape[i]! + 0.6);
    }
    path.closePath();
    return path;
  }

  drawRidge(ctx: CanvasRenderingContext2D, palette: HolidaySnowPalette): void {
    if (this.ridgeDirty || !this.ridgePath) {
      this.ridgePath = this.buildRidgePath();
      this.ridgeDirty = false;
    }

    if (
      !this.gradient ||
      this.gradientCtx !== ctx ||
      this.gradientPalette !== palette ||
      this.gradientY !== this.ridge.y
    ) {
      const gradient = ctx.createLinearGradient(0, this.ridge.y - 6, 0, this.ridge.y + 3);
      gradient.addColorStop(0, palette.driftTopRgba);
      gradient.addColorStop(1, palette.driftBottomRgba);
      this.gradient = gradient;
      this.gradientCtx = ctx;
      this.gradientPalette = palette;
      this.gradientY = this.ridge.y;
    }

    ctx.fillStyle = this.gradient;
    ctx.fill(this.ridgePath);
    if (palette.driftStrokeRgba) {
      ctx.strokeStyle = palette.driftStrokeRgba;
      ctx.lineWidth = 0.75;
      ctx.stroke(this.ridgePath);
    }
  }

  stepAndDraw(
    ctx: CanvasRenderingContext2D,
    timeSeconds: number,
    dt: number,
    palette: HolidaySnowPalette,
  ): void {
    ctx.clearRect(0, 0, this.width, this.height);
    const columns = this.snowDepth.length;
    if (this.width <= 0 || this.height <= 0 || columns <= 32) return;

    if (dt > 0) this.drawFlakes(ctx, timeSeconds, dt, palette);
    this.drawPuffs(ctx, dt, palette);
    ctx.globalAlpha = 1;
    this.drawRidge(ctx, palette);
  }
}

const HolidaySnowPalettes: Record<"dark" | "light", HolidaySnowPalette> = {
  dark: {
    flakeRgb: "255,255,255",
    flakeAlphaScale: 1,
    puffRgb: "255,255,255",
    puffAlphaScale: 0.85,
    driftTopRgba: "rgba(255,255,255,0.98)",
    driftBottomRgba: "rgba(206,224,246,0.95)",
  },
  light: {
    flakeRgb: "110,162,218",
    flakeAlphaScale: 0.85,
    puffRgb: "92,152,216",
    puffAlphaScale: 0.78,
    driftTopRgba: "rgba(235,245,255,0.98)",
    driftBottomRgba: "rgba(168,204,240,0.92)",
    driftStrokeRgba: "rgba(92,152,216,0.38)",
  },
};

function mountHolidaySnow({
  host,
  canvas,
  getTextLength,
  palette = HolidaySnowPalettes.dark,
  reducedMotion = false,
  geometry = {},
}: HolidaySnowMountOptions): HolidaySnowHandle {
  const simulation = new HolidaySnowSimulation();
  let ctx: CanvasRenderingContext2D | null = null;
  let width = 0;
  let raf = 0;
  let previousFrame = 0;
  let lastDraw = 0;
  let destroyed = false;
  let visible = true;
  let lastPuffAt = 0;
  let previousLength = getTextLength();
  let activePalette = palette;

  function drawStatic() {
    if (ctx) simulation.stepAndDraw(ctx, 0, 0, activePalette);
  }

  function stop() {
    if (raf) window.cancelAnimationFrame(raf);
    raf = 0;
    previousFrame = 0;
    lastDraw = 0;
  }

  function frame(now: number) {
    raf = 0;
    if (destroyed || document.hidden || !visible) {
      previousFrame = 0;
      lastDraw = 0;
      return;
    }

    // The original caps the ambient loop at roughly 30 fps unless puffs are active.
    if (!simulation.hasActivePuffs() && lastDraw > 0 && now - lastDraw < 33) {
      raf = window.requestAnimationFrame(frame);
      return;
    }

    const dt = previousFrame > 0 ? Math.min(0.05, (now - previousFrame) / 1000) : 0.016;
    previousFrame = now;
    lastDraw = now;
    if (ctx) simulation.stepAndDraw(ctx, now / 1000, dt, activePalette);
    raf = window.requestAnimationFrame(frame);
  }

  function start() {
    if (destroyed || reducedMotion || document.hidden || !visible || raf !== 0) return;
    previousFrame = 0;
    lastDraw = 0;
    raf = window.requestAnimationFrame(frame);
  }

  function resize() {
    const hostWidth = host.clientWidth;
    if (hostWidth <= 0 || hostWidth === width) return;
    width = hostWidth;

    const canvasWidth = hostWidth + 32;
    canvas.style.left = "-16px";
    canvas.style.top = `${geometry.canvasTop ?? -101}px`;
    ctx = setupCanvas(canvas, canvasWidth, 124);
    simulation.resize(canvasWidth, 124, { x: 11, y: geometry.ridgeY ?? 96, w: hostWidth + 10 });

    if (reducedMotion) drawStatic();
    else start();
  }

  function onTextLength(length: number) {
    if (reducedMotion || document.hidden || !visible) {
      previousLength = length;
      return;
    }
    const now = performance.now();
    if (length === 0 && previousLength >= 2) {
      simulation.puff(22, 0.04);
    } else if (length > 0 && now - lastPuffAt > 90) {
      lastPuffAt = now;
      simulation.puff(5, 0.74);
    }
    previousLength = length;
  }

  const stopObservingResize = observeResize(host, resize);

  const intersectionObserver = new IntersectionObserver(
    (entries) => {
      const entry = entries[entries.length - 1];
      visible = entry ? entry.isIntersecting : false;
      if (visible) start();
      else stop();
    },
    { rootMargin: "120px" },
  );
  intersectionObserver.observe(host);

  const onVisibilityChange = () => {
    if (document.hidden) stop();
    else start();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  resize();

  return {
    onTextLength,
    puff: (count, scale) => simulation.puff(count, scale),
    setPalette(nextPalette) {
      activePalette = nextPalette;
      if (reducedMotion) drawStatic();
    },
    destroy() {
      destroyed = true;
      stop();
      stopObservingResize();
      intersectionObserver.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
}

export { HolidaySnowPalettes, mountHolidaySnow };
export type { HolidaySnowGeometry, HolidaySnowHandle, HolidaySnowMountOptions, HolidaySnowPalette };
