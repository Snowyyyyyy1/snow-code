export function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function makeRng(seed = 5): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 1831565813) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function setupCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
): CanvasRenderingContext2D | null {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cssWidth = Math.max(0, width);
  const cssHeight = Math.max(0, height);
  canvas.width = Math.max(1, Math.round(cssWidth * dpr));
  canvas.height = Math.max(1, Math.round(cssHeight * dpr));
  // Overlay invariants live here, not in classes: without the stylesheet an in-flow canvas
  // sized from its observed host grows the host forever, and it would swallow clicks.
  canvas.style.position = "absolute";
  canvas.style.pointerEvents = "none";
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}
