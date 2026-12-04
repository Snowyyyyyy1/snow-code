import { observeResize } from "~/lib/observeResize";

/*
 * Clean-room reconstruction of Google Antigravity v2.38.0's holiday frost overlay.
 * Behavior and constants were recovered from the served UI bundle for local analysis.
 */

function frostClamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function makeFrostRng(seed = 5): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 1831565813) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function setupFrostCanvas(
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

interface HolidayFrostPalette {
  hazeRgb: string;
  hazeAlpha0: number;
  hazeAlpha1: number;
  speckRgb: string;
  speckAlphaScale: number;
  fernRgb: string;
  fernAlphaScale: number;
  rimRgb: string;
  rimAlpha: number;
}

interface FrostSpeck {
  x: number;
  y: number;
  d: number;
  baseAlpha: number;
  size: number;
}

interface FrostFernSeed {
  x: number;
  y: number;
  angle: number;
  distance: number;
}

interface FrostFern {
  seed: number;
  x: number;
  y: number;
  angle: number;
  length: number;
  near: number;
  baseAlpha: number;
}

interface FrostAssets {
  specks: FrostSpeck[];
  ferns: FrostFern[];
}

interface DrawHolidayFrostOptions {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  grow: number;
  topRightRadius?: number;
  bottomLeftRadius?: number;
  palette?: HolidayFrostPalette;
}

interface HolidayFrostMountOptions {
  host: HTMLElement;
  canvas: HTMLCanvasElement;
  card?: HTMLElement | null;
  getTextLength: () => number;
  palette?: HolidayFrostPalette;
  reducedMotion?: boolean;
}

interface HolidayFrostHandle {
  onTextLength: (length: number) => void;
  redraw: () => void;
  setPalette: (palette: HolidayFrostPalette) => void;
  destroy: () => void;
}

const HolidayFrostPalettes: Record<"dark" | "light", HolidayFrostPalette> = {
  dark: {
    hazeRgb: "196,224,255",
    hazeAlpha0: 0.13,
    hazeAlpha1: 0.05,
    speckRgb: "230,242,255",
    speckAlphaScale: 1,
    fernRgb: "226,240,255",
    fernAlphaScale: 1,
    rimRgb: "235,246,255",
    rimAlpha: 0.42,
  },
  light: {
    hazeRgb: "110,162,218",
    hazeAlpha0: 0.14,
    hazeAlpha1: 0.055,
    speckRgb: "74,128,188",
    speckAlphaScale: 0.85,
    fernRgb: "62,118,182",
    fernAlphaScale: 1.05,
    rimRgb: "92,152,216",
    rimAlpha: 0.42,
  },
};

const FROST_FULL_WIDTH = 175 * (1 + 0.36);
const frostSpeckCache = new Map<string, FrostSpeck[]>();
const frostFernCache = new Map<string, FrostFern[]>();

function cacheGetLRU<V>(cache: Map<string, V>, key: string): V | undefined {
  const value = cache.get(key);
  if (value !== undefined) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

function cacheSetLRU<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= 16) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function makeFrostAssets(seed: number, scale: number, cornerRadius: number): FrostAssets {
  let key = `${seed}:${scale.toFixed(3)}`;
  let specks = cacheGetLRU(frostSpeckCache, key);

  if (!specks) {
    const maxDistance = 175 * scale;
    const random = makeFrostRng(seed);
    const count = Math.round(1300 * scale);
    specks = [];

    for (let i = 0; i < count; i++) {
      const distance = Math.pow(random(), 1.7) * maxDistance;
      const angle = (random() * Math.PI) / 2;
      const alphaRandom = random();
      const large = random() < 0.08;
      specks.push({
        x: Math.cos(angle) * distance,
        y: Math.sin(angle) * distance,
        d: distance,
        baseAlpha: 0.05 + alphaRandom * 0.3,
        size: large ? 1.4 : 0.8,
      });
    }
    cacheSetLRU(frostSpeckCache, key, specks);
  }

  key = `${key}:${cornerRadius.toFixed(1)}`;
  let ferns = cacheGetLRU(frostFernCache, key);

  if (!ferns) {
    const random = makeFrostRng(seed + 99);
    const fernSeeds: FrostFernSeed[] = [];

    for (let x = cornerRadius - 2; x < 150 * scale; x += 9 + random() * 7) {
      fernSeeds.push({
        x,
        y: 0,
        angle: Math.PI / 2 + (random() - 0.5) * 0.9,
        distance: x,
      });
    }

    for (let y = cornerRadius - 2; y < 84 * scale + 12; y += 9 + random() * 7) {
      fernSeeds.push({
        x: 0,
        y,
        angle: (random() - 0.5) * 0.9,
        distance: y * 1.7,
      });
    }

    for (let i = 0; i < 2; i++) {
      const arcAngle = Math.PI + ((i + 0.5) / 2) * (Math.PI / 2);
      fernSeeds.push({
        x: cornerRadius + Math.cos(arcAngle) * cornerRadius,
        y: cornerRadius + Math.sin(arcAngle) * cornerRadius,
        angle: arcAngle + Math.PI + (random() - 0.5) * 0.4,
        distance: 30 * scale,
      });
    }

    ferns = fernSeeds.map((fern, index) => {
      const near = 1 - frostClamp01(fern.distance / (150 * scale));
      const length = (5 + 24 * Math.pow(near, 1.3)) * Math.pow(scale, 0.5) * (0.6 + random() * 0.7);
      return {
        seed: seed * 13 + index * 101,
        x: fern.x,
        y: fern.y,
        angle: fern.angle,
        length,
        near,
        baseAlpha: 0.1 + 0.3 * near,
      };
    });

    cacheSetLRU(frostFernCache, key, ferns);
  }

  return { specks, ferns };
}

function drawFrostBranch(
  ctx: CanvasRenderingContext2D,
  seed: number,
  startX: number,
  startY: number,
  angle: number,
  length: number,
  depth: number,
  alpha: number,
  visibleRatio: number,
): void {
  if (visibleRatio <= 0 || length < 2.5) return;

  const random = makeFrostRng(seed);
  const segments = Math.max(3, Math.round(length / 4.5));
  const step = length / segments;
  let x = startX;
  let y = startY;

  for (let segment = 1; segment <= segments; segment++) {
    angle += (random() - 0.5) * 0.16;
    const progress = segment / segments;
    const segmentStart = (segment - 1) / segments;
    const branchWidthRandom = random();
    const branchLengthRandom = random();
    const nextX = x + Math.cos(angle) * step;
    const nextY = y + Math.sin(angle) * step;

    if (segmentStart < visibleRatio) {
      const segmentPortion = frostClamp01((visibleRatio - segmentStart) * segments);
      ctx.globalAlpha = frostClamp01(alpha * (1 - progress * 0.7));
      ctx.lineWidth = Math.max(0.45, (1.05 - depth * 0.28) * (1 - progress * 0.45));
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + (nextX - x) * segmentPortion, y + (nextY - y) * segmentPortion);
      ctx.stroke();

      const canBranch =
        (depth < 1 || (depth < 2 && length > 13)) && segment < segments && segmentPortion >= 1;
      if (canBranch) {
        const branchLength = length * 0.36 * (1 - progress * 0.8) * (0.7 + branchWidthRandom * 0.6);
        const branchVisible = frostClamp01(
          ((visibleRatio - progress) / (1 - progress + 0.001)) * 1.15,
        );
        const childSeed = (seed * 31 + segment * 7) % 2147483000;
        drawFrostBranch(
          ctx,
          childSeed + 1,
          nextX,
          nextY,
          angle + 0.95,
          branchLength,
          depth + 1,
          alpha * 0.8,
          branchVisible,
        );
        drawFrostBranch(
          ctx,
          childSeed + 2,
          nextX,
          nextY,
          angle - 0.95,
          branchLength * (0.6 + branchLengthRandom * 0.6),
          depth + 1,
          alpha * 0.8,
          branchVisible,
        );
      }
    }

    x = nextX;
    y = nextY;
  }
}

function drawFrostCorner(
  ctx: CanvasRenderingContext2D,
  translateX: number,
  translateY: number,
  scaleX: number,
  scaleY: number,
  scale: number,
  seed: number,
  grow: number,
  cornerRadius: number,
  palette: HolidayFrostPalette,
): void {
  const radius = 175 * scale * (0.25 + 0.75 * grow);
  if (radius <= 1) return;

  const rimRadius = Math.max(1, Math.min(cornerRadius, radius));
  const assets = makeFrostAssets(seed, scale, rimRadius);

  ctx.save();
  ctx.translate(translateX, translateY);
  ctx.scale(scaleX, scaleY);

  const haze = ctx.createRadialGradient(0, 0, 0, 0, 0, radius);
  haze.addColorStop(0, `rgba(${palette.hazeRgb},${palette.hazeAlpha0 * grow})`);
  haze.addColorStop(0.45, `rgba(${palette.hazeRgb},${palette.hazeAlpha1 * grow})`);
  haze.addColorStop(1, `rgba(${palette.hazeRgb},0)`);
  ctx.fillStyle = haze;
  ctx.fillRect(0, 0, radius, radius);

  const speckAlphaScale = 0.35 * palette.speckAlphaScale * grow;
  if (speckAlphaScale > 0.002) {
    const buckets = Array.from({ length: 8 }, (): FrostSpeck[] => []);
    for (const speck of assets.specks) {
      if (speck.d > radius) continue;
      const strength = (1 - speck.d / radius) * speck.baseAlpha * palette.speckAlphaScale * grow;
      const bucket = Math.min(7, Math.floor((strength / speckAlphaScale) * 8));
      buckets[bucket]!.push(speck);
    }

    ctx.fillStyle = `rgb(${palette.speckRgb})`;
    for (let i = 0; i < 8; i++) {
      const bucket = buckets[i]!;
      if (bucket.length === 0) continue;
      ctx.globalAlpha = frostClamp01(((i + 0.5) / 8) * speckAlphaScale);
      for (const speck of bucket) {
        ctx.fillRect(speck.x, speck.y, speck.size, speck.size);
      }
    }
  }

  ctx.strokeStyle = `rgb(${palette.fernRgb})`;
  for (const fern of assets.ferns) {
    const visibleRatio = frostClamp01(grow * 1.7 - (1 - fern.near) * 0.7);
    drawFrostBranch(
      ctx,
      fern.seed,
      fern.x,
      fern.y,
      fern.angle,
      fern.length,
      0,
      fern.baseAlpha * palette.fernAlphaScale,
      visibleRatio,
    );
  }

  ctx.globalAlpha = 1;
  const rim = ctx.createRadialGradient(0, 0, 0, 0, 0, radius * 0.9);
  rim.addColorStop(0, `rgba(${palette.rimRgb},${palette.rimAlpha * grow})`);
  rim.addColorStop(1, `rgba(${palette.rimRgb},0)`);
  ctx.strokeStyle = rim;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(radius, 0.5);
  ctx.lineTo(rimRadius, 0.5);
  ctx.arc(rimRadius, rimRadius, Math.max(0.5, rimRadius - 0.5), -Math.PI / 2, Math.PI, true);
  ctx.lineTo(0.5, radius);
  ctx.stroke();
  ctx.restore();
}

function drawHolidayFrost({
  ctx,
  width,
  height,
  grow,
  topRightRadius = 20,
  bottomLeftRadius = 20,
  palette = HolidayFrostPalettes.dark,
}: DrawHolidayFrostOptions): void {
  ctx.clearRect(0, 0, width, height);
  if (grow < 0.01 || width <= 0 || height <= 0) return;

  const scale = width <= 0 ? 0 : Math.min(1, (width * 0.92) / FROST_FULL_WIDTH);
  if (scale <= 0) return;

  drawFrostCorner(ctx, width, 0, -1, 1, scale, 7, grow, topRightRadius, palette);
  drawFrostCorner(ctx, 0, height, 1, -1, 0.36 * scale, 23, grow, bottomLeftRadius, palette);
}

function frostTargetForTextLength(length: number): number {
  return 1 - Math.min(1, Math.max(0, length) / 24) * 0.94;
}

function parsePositiveRadius(
  computedStyle: CSSStyleDeclaration,
  property: "borderTopRightRadius" | "borderBottomLeftRadius",
): number {
  const value = Number.parseFloat(computedStyle[property]);
  return Number.isFinite(value) && value > 0 ? value : 20;
}

function mountHolidayFrost({
  host,
  canvas,
  card,
  getTextLength,
  palette = HolidayFrostPalettes.dark,
  reducedMotion = false,
}: HolidayFrostMountOptions): HolidayFrostHandle {
  let ctx: CanvasRenderingContext2D | null = null;
  let width = 0;
  let height = 0;
  let topRightRadius = 20;
  let bottomLeftRadius = 20;
  let target = frostTargetForTextLength(getTextLength());
  let current = reducedMotion ? 1 : 0;
  let raf = 0;
  let previousFrame = 0;
  let destroyed = false;
  let activePalette = palette;

  function draw() {
    if (!ctx || width <= 0 || height <= 0) return;
    drawHolidayFrost({
      ctx,
      width,
      height,
      grow: reducedMotion ? 1 : current,
      topRightRadius,
      bottomLeftRadius,
      palette: activePalette,
    });
  }

  function setReducedMotionOpacity() {
    canvas.style.opacity = target.toFixed(3);
  }

  function stop() {
    if (raf) window.cancelAnimationFrame(raf);
    raf = 0;
    previousFrame = 0;
  }

  function frame(now: number) {
    raf = 0;
    if (destroyed || document.hidden) {
      previousFrame = 0;
      return;
    }

    const dt = previousFrame > 0 ? Math.min(0.05, (now - previousFrame) / 1000) : 0.016;
    previousFrame = now;
    const delta = target - current;

    if (Math.abs(delta) > 0.003) {
      current += delta * Math.min(1, dt * (delta > 0 ? 1.1 : 3.4));
      draw();
      raf = window.requestAnimationFrame(frame);
    } else {
      if (current !== target) {
        current = target;
        draw();
      }
      previousFrame = 0;
    }
  }

  function queue() {
    if (destroyed || reducedMotion || document.hidden || raf !== 0) return;
    if (Math.abs(target - current) <= 0.003) return;
    previousFrame = 0;
    raf = window.requestAnimationFrame(frame);
  }

  function resize() {
    const nextWidth = host.clientWidth;
    const nextHeight = host.clientHeight;
    if (nextWidth <= 0 || nextHeight <= 0) return;

    const computed = window.getComputedStyle(card || host.parentElement || host);
    topRightRadius = parsePositiveRadius(computed, "borderTopRightRadius");
    bottomLeftRadius = parsePositiveRadius(computed, "borderBottomLeftRadius");
    width = nextWidth;
    height = nextHeight;
    ctx = setupFrostCanvas(canvas, width, height);
    draw();
    queue();
  }

  function onTextLength(length: number) {
    const nextTarget = frostTargetForTextLength(length);
    if (nextTarget === target) return;
    target = nextTarget;
    if (reducedMotion) setReducedMotionOpacity();
    else queue();
  }

  function onVisibilityChange() {
    if (document.hidden) stop();
    else queue();
  }

  if (reducedMotion) {
    canvas.style.transition = "opacity 220ms ease";
    setReducedMotionOpacity();
  } else {
    canvas.style.transition = "";
    canvas.style.opacity = "1";
  }

  resize();
  const stopObservingResize = observeResize(card || host, resize);
  document.addEventListener("visibilitychange", onVisibilityChange);

  return {
    onTextLength,
    redraw: draw,
    setPalette(nextPalette) {
      activePalette = nextPalette;
      draw();
    },
    destroy() {
      destroyed = true;
      stop();
      stopObservingResize();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
}

export { HolidayFrostPalettes, mountHolidayFrost };
export type {
  DrawHolidayFrostOptions,
  FrostAssets,
  FrostFern,
  FrostSpeck,
  HolidayFrostHandle,
  HolidayFrostMountOptions,
  HolidayFrostPalette,
};
