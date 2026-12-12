// oxlint-disable effecttsgo/global-random, effecttsgo/global-timers -- Idle fidgets are DOM animation timers outside any Effect runtime.
import type { AttentionTarget, AttentionTimings } from "./attention.ts";
import { COLORS, SHAPES } from "./catalog.ts";
import { Character, STILL_BELOW_PX } from "./character.ts";
import { type SceneNode, VIEW_BOX } from "./scene.ts";
import type { CharacterEvent, CharacterFrame } from "./types.ts";

export interface CharacterHandle {
  update(frame: CharacterFrame): void;
  react(event: CharacterEvent): void;
  attend(target: AttentionTarget): void;
  /** What the character shows right now, for previews and debugging. */
  inspect(): Character["snapshot"];
  destroy(): void;
}

export interface MountOptions {
  readonly seed?: string;
  readonly timings?: AttentionTimings;
  /** Overrides the `prefers-reduced-motion` media query, for previews. */
  readonly reducedMotion?: boolean;
}

const SVG_NS = "http://www.w3.org/2000/svg";
// Busy characters draw at 30 fps at most: plenty for a soft body, half the cost on 60 Hz+ screens.
const FRAME_MS = 1000 / 30;
const QUIET_MIN_MS = 3000;
const QUIET_SPAN_MS = 5000;

interface Mounted {
  attend(target: AttentionTarget): void;
  release(id: string): void;
  presence(present: boolean): void;
  pointer(x: number, y: number): void;
}

const live = new Set<Mounted>();

/** Tells every mounted character something happened on screen. Hosts report; characters decide. */
export function reportAttention(target: AttentionTarget) {
  for (const mounted of live) mounted.attend(target);
}

/** Tells every mounted character a reported target is gone (a card closed, a drag left). */
export function releaseAttention(id: string) {
  for (const mounted of live) mounted.release(id);
}

/** Tells every mounted character whether the user is there (window focus, visibility). */
export function reportPresence(present: boolean) {
  // A pointer move still waiting for its frame happened before this change; keep that order.
  flushPointer();
  for (const mounted of live) mounted.presence(present);
}

// Pointer events can fire several times a frame; characters only hear the latest one per frame.
let pointerAt: readonly [number, number] | null = null;
const flushPointer = () => {
  const point = pointerAt;
  pointerAt = null;
  if (point) for (const mounted of live) mounted.pointer(point[0], point[1]);
};
const onPointer = (event: PointerEvent) => {
  if (pointerAt === null) requestAnimationFrame(flushPointer);
  pointerAt = [event.clientX, event.clientY];
};
const onFocus = () => reportPresence(true);
const onBlur = () => reportPresence(false);
const onVisibility = () => reportPresence(document.visibilityState === "visible");

function listen(on: boolean) {
  const method = on ? "addEventListener" : "removeEventListener";
  window[method](
    "pointermove",
    onPointer as EventListener,
    { passive: true } as AddEventListenerOptions,
  );
  window[method]("focus", onFocus);
  window[method]("blur", onBlur);
  document[method]("visibilitychange", onVisibility);
}

const attrsOf = new WeakMap<Element, Record<string, string>>();
const keysOf = new WeakMap<Element, string>();

function create(node: SceneNode): Element {
  const element = document.createElementNS(SVG_NS, node.tag);
  patchElement(element, node);
  return element;
}

function patchElement(element: Element, node: SceneNode) {
  const previous = attrsOf.get(element) ?? {};
  const next: Record<string, string> = {};
  for (const [name, value] of Object.entries(node.attrs)) {
    const text = String(value);
    next[name] = text;
    if (previous[name] !== text) element.setAttribute(name, text);
  }
  for (const name of Object.keys(previous)) if (!(name in next)) element.removeAttribute(name);
  attrsOf.set(element, next);
  patchChildren(element, node.children ?? []);
}

/** Patches `parent`'s children in place while their keys match; rebuilds them when they change. */
function patchChildren(parent: Element, nodes: ReadonlyArray<SceneNode>) {
  const keys = nodes.map((node) => `${node.tag}:${node.key}`).join("|");
  if (keysOf.get(parent) !== keys) {
    parent.replaceChildren(...nodes.map(create));
    keysOf.set(parent, keys);
    return;
  }
  nodes.forEach((node, index) => patchElement(parent.children[index]!, node));
}

let mounts = 0;

const prefersReducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)");

/** Draws a character into `host` and owns its children until `destroy`. A resting one draws nothing. */
export function mount(
  host: HTMLElement,
  initial: CharacterFrame,
  options: MountOptions = {},
): CharacterHandle {
  const id = `bot-character-${(mounts += 1)}`;
  let frame = initial;
  const reducedQuery = prefersReducedMotion();
  const reduced = () => options.reducedMotion ?? reducedQuery.matches;
  const character = new Character({
    look: frame.look,
    state: frame.state,
    size: frame.size,
    ...(frame.still === undefined ? {} : { still: frame.still }),
    reducedMotion: reduced(),
    seed: options.seed ?? id,
    ...(options.timings ? { timings: options.timings } : {}),
  });
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${VIEW_BOX} ${VIEW_BOX}`);
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.style.display = "block";
  svg.style.overflow = "visible";
  host.replaceChildren(svg);
  const draw = () => patchChildren(svg, character.scene(id));
  draw();

  let request = 0;
  let last = 0;
  let wall = performance.now();
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let visible = true;
  const responsive = () => !(frame.still ?? frame.size < STILL_BELOW_PX);

  // Time spent resting still counts: attention moods (drowsy, dozing) depend on it.
  const sync = () => {
    const now = performance.now();
    if (request === 0) character.elapse((now - wall) / 1000);
    wall = now;
  };

  // A resting character wakes for a fidget, or sooner when the user's absence changes its mood.
  const rest = () => {
    clearTimeout(quiet);
    if (reduced()) return;
    const fidgetIn = QUIET_MIN_MS + Math.random() * QUIET_SPAN_MS;
    const moodIn = character.nextMoodChange * 1000 + 50;
    quiet = setTimeout(
      () => {
        sync();
        const awake = visible && document.visibilityState === "visible";
        if (awake && (moodIn < fidgetIn || character.fidget())) start();
        else rest();
      },
      Math.min(fidgetIn, moodIn),
    );
  };

  // The first frame always steps: it may be stamped before `start` ran, and a fresh report only
  // reaches the gaze once the character has stepped.
  const tick = (now: number) => {
    request = 0;
    if (last === 0 || now - last >= FRAME_MS - 1) {
      if (character.step(last === 0 ? 0 : Math.max(0, now - last) / 1000)) draw();
      last = now;
    }
    wall = performance.now();
    if (character.animating && visible) request = requestAnimationFrame(tick);
    else rest();
  };

  function start() {
    if (request !== 0 || !visible) return;
    sync();
    clearTimeout(quiet);
    last = 0;
    request = requestAnimationFrame(tick);
  }

  const placeOrigin = () => {
    const rect = host.getBoundingClientRect();
    character.setOrigin(rect.left + rect.width / 2, rect.top + rect.height / 2, rect.width);
  };

  const mounted: Mounted = {
    attend(target) {
      if (!responsive()) return;
      sync();
      placeOrigin();
      character.attend(target);
      start();
    },
    release(id) {
      character.release(id);
      start();
    },
    presence(present) {
      sync();
      character.presence(present);
      if (present) start();
    },
    pointer(x, y) {
      if (!responsive() || !visible) return;
      mounted.attend({ id: "pointer", kind: "pointer", point: [x, y] });
    },
  };

  const onEnter = () => mounted.attend({ id: "hover", kind: "hoverSelf" });
  const onLeave = () => character.release("hover");
  host.addEventListener("pointerenter", onEnter);
  host.addEventListener("pointerleave", onLeave);
  const onReduced = () => {
    character.setReducedMotion(reduced());
    draw();
    start();
  };
  reducedQuery.addEventListener("change", onReduced);
  const observer = new IntersectionObserver((entries) => {
    visible = entries.at(-1)?.isIntersecting ?? true;
    if (visible) start();
  });
  observer.observe(host);
  if (live.size === 0) listen(true);
  live.add(mounted);
  start();

  return {
    update(next) {
      const previous = frame;
      frame = next;
      sync();
      if (previous.look.shape !== next.look.shape || previous.look.color !== next.look.color)
        character.setLook(next.look);
      if (previous.size !== next.size || previous.still !== next.still)
        character.setSize(next.size, next.still);
      character.setState(next.state);
      draw();
      start();
    },
    react(event) {
      sync();
      character.react(event);
      start();
    },
    attend: mounted.attend,
    inspect: () => character.snapshot,
    destroy() {
      if (request !== 0) cancelAnimationFrame(request);
      clearTimeout(quiet);
      observer.disconnect();
      reducedQuery.removeEventListener("change", onReduced);
      host.removeEventListener("pointerenter", onEnter);
      host.removeEventListener("pointerleave", onLeave);
      live.delete(mounted);
      if (live.size === 0) listen(false);
      host.replaceChildren();
    },
  };
}

export { COLORS, SHAPES };

export const characterRenderer = { shapes: SHAPES, colors: COLORS, mount };
