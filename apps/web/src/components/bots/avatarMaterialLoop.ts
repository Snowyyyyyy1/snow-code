import { materialRasterSide, renderMaterial, type Rgb, type TextMaterial } from "./avatarMaterial";

/**
 * Copies hidden characters into text-material canvases. A change in a character's host marks it
 * dirty; one shared loop redraws dirty on-screen avatars. Each redraw loads an SVG image (~2 ms of
 * main thread), so the loop caps each avatar and all avatars together, longest-waiting first.
 */

// Text reads as text at this rate.
const FRAME_MS = 1000 / 12;
// At most this often across all avatars, so many moving avatars slow each other, not the page.
const DRAW_GAP_MS = 1000 / 60;
// Lets a frame whose timestamp lands a little early still count, so 60 Hz does not skip a frame.
const SLACK_MS = 1;

interface Surface {
  readonly host: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly material: TextMaterial;
  readonly size: number;
  dirty: boolean;
  visible: boolean;
  busy: boolean;
  drawnAt: number;
  background: Rgb | null;
}

const surfaces = new Set<Surface>();
let frameRequest = 0;
let lastDrawAt = -Infinity;
let stopWatching: (() => void) | null = null;

function requestFrame() {
  if (frameRequest === 0) frameRequest = requestAnimationFrame(tick);
}

function tick(now: number) {
  frameRequest = 0;
  if (document.hidden) return;
  let next: Surface | null = null;
  let waiting = false;
  for (const surface of surfaces) {
    if (!surface.dirty || !surface.visible) continue;
    waiting = true;
    if (surface.busy || now - surface.drawnAt < FRAME_MS - SLACK_MS) continue;
    if (next === null || surface.drawnAt < next.drawnAt) next = surface;
  }
  if (next !== null && now - lastDrawAt >= DRAW_GAP_MS - SLACK_MS) {
    lastDrawAt = now;
    next.dirty = false;
    next.drawnAt = now;
    void draw(next);
  }
  if (waiting) requestFrame();
}

async function draw(surface: Surface) {
  const frame = await capture(surface);
  if (frame === null || !surfaces.has(surface)) return;
  surface.background ??= backgroundOf(surface.canvas);
  renderMaterial(frame, {
    canvas: surface.canvas,
    material: surface.material,
    size: surface.size,
    dpr: window.devicePixelRatio || 1,
    background: surface.background,
  });
}

/** The character's current frame as an image: its canvas, or its SVG drawn at the raster's size. */
async function capture(surface: Surface): Promise<CanvasImageSource | null> {
  const canvas = surface.host.querySelector("canvas");
  if (canvas !== null) return canvas;
  const svg = surface.host.querySelector("svg");
  if (svg === null) return null;
  surface.busy = true;
  const side = String(materialRasterSide(surface.material, surface.size));
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("width", side);
  clone.setAttribute("height", side);
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const url = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(clone)], { type: "image/svg+xml" }),
  );
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } catch {
    // A frame that fails to decode is skipped; the next change draws again.
    return null;
  } finally {
    URL.revokeObjectURL(url);
    surface.busy = false;
  }
}

/** The nearest opaque background behind `element`, read through a canvas so any colour syntax works. */
function backgroundOf(element: Element): Rgb {
  let color = "rgb(255, 255, 255)";
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    const value = getComputedStyle(node).backgroundColor;
    if (value !== "transparent" && !/^rgba\(.*,\s*0\)$|\/\s*0\)$/.test(value)) {
      color = value;
      break;
    }
  }
  const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  probe.canvas.width = probe.canvas.height = 1;
  probe.fillStyle = "#fff";
  probe.fillRect(0, 0, 1, 1);
  probe.fillStyle = color;
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
  return [r!, g!, b!];
}

// A theme switch changes the surface colour behind every avatar; a shown tab resumes the loop.
function watchPage(): () => void {
  const theme = new MutationObserver(() => {
    for (const surface of surfaces) {
      surface.background = null;
      surface.dirty = true;
    }
    requestFrame();
  });
  theme.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style", "data-theme"],
  });
  const onVisibilityChange = () => {
    if (!document.hidden) requestFrame();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    theme.disconnect();
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

/** Redraws `host`'s character into `canvas` as `material` until the returned function runs. */
export function attachMaterial({
  host,
  canvas,
  material,
  size,
}: {
  readonly host: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly material: TextMaterial;
  readonly size: number;
}): () => void {
  const surface: Surface = {
    host,
    canvas,
    material,
    size,
    dirty: true,
    visible: true,
    busy: false,
    drawnAt: -Infinity,
    background: null,
  };
  const markDirty = () => {
    surface.dirty = true;
    requestFrame();
  };
  const changes = new MutationObserver(markDirty);
  changes.observe(host, { attributes: true, childList: true, subtree: true, characterData: true });
  const visibility = new IntersectionObserver((entries) => {
    surface.visible = entries.at(-1)?.isIntersecting ?? true;
    if (surface.visible && surface.dirty) requestFrame();
  });
  visibility.observe(canvas);
  surfaces.add(surface);
  stopWatching ??= watchPage();
  requestFrame();
  return () => {
    surfaces.delete(surface);
    changes.disconnect();
    visibility.disconnect();
    if (surfaces.size === 0) {
      stopWatching?.();
      stopWatching = null;
    }
  };
}
