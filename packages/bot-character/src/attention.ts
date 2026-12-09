import { clamp, lerp, smoothstep } from "./math.ts";
import type { Point } from "./types.ts";

/**
 * What happened on screen. Hosts report geometry and a kind, never content: the character
 * decides where to look and how.
 */
export const ATTENTION_KINDS = [
  "prompt",
  "drop",
  "hoverSelf",
  "send",
  "typing",
  "streaming",
  "notice",
  "selection",
  "touch",
  "keyboard",
  "scroll",
  "pointer",
] as const;

export type AttentionKind = (typeof ATTENTION_KINDS)[number];

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface AttentionTarget {
  /** Reports with the same id update one target, so a moving thing is followed, not re-noticed. */
  readonly id?: string;
  readonly kind: AttentionKind;
  /** Where it is, in the same coordinate space as the character's origin (CSS pixels on web). */
  readonly point?: Point;
  readonly rect?: Rect;
  /** For `send`: the gaze travels from `point` to here, following the message. */
  readonly to?: Point;
  readonly priority?: number;
  /** Seconds without a fresh report before the target is forgotten. */
  readonly ttl?: number;
}

interface KindRule {
  readonly priority: number;
  readonly ttl: number;
  /** Whether a report means the user is there. */
  readonly user: boolean;
}

/** The priority table. A busy state only looks up for targets at or above its focus. */
export const ATTENTION_RULES: Readonly<Record<AttentionKind, KindRule>> = {
  prompt: { priority: 90, ttl: Infinity, user: false },
  drop: { priority: 80, ttl: 0.8, user: true },
  hoverSelf: { priority: 75, ttl: Infinity, user: true },
  send: { priority: 70, ttl: 1.6, user: true },
  typing: { priority: 60, ttl: 1.4, user: true },
  streaming: { priority: 50, ttl: 2, user: false },
  notice: { priority: 45, ttl: 1.4, user: false },
  selection: { priority: 40, ttl: 2.2, user: true },
  touch: { priority: 40, ttl: 1.2, user: true },
  keyboard: { priority: 35, ttl: 1.6, user: true },
  scroll: { priority: 30, ttl: 1.1, user: true },
  pointer: { priority: 20, ttl: 1.6, user: true },
};

/** A mood the attention layer asks the face and body to show. */
export type AttentionMood = "shy" | "excited" | "expectant" | "restless" | "drowsy" | "dozing";

export interface AttentionTimings {
  /** Seconds without user activity before the character looks around, gets drowsy, dozes. */
  readonly restless: number;
  readonly drowsy: number;
  readonly doze: number;
  /** The same, counted from when the window lost focus. */
  readonly awayDrowsy: number;
  readonly awayDoze: number;
}

export const DEFAULT_TIMINGS: AttentionTimings = {
  restless: 25,
  drowsy: 90,
  doze: 180,
  awayDrowsy: 4,
  awayDoze: 12,
};

export interface AttentionOutput {
  /** Where to look, -1 to 1 on each axis, or null to leave the gaze to the state. */
  readonly gaze: Point | null;
  /** How much the body turns towards it, -1 to 1. */
  readonly turn: number;
  /** True for a jump to a new target; false while following one. */
  readonly saccade: boolean;
  readonly mood: AttentionMood | null;
  /** Rises on each keystroke the user types, then fades: the character nods along. */
  readonly nod: number;
}

interface Tracked {
  readonly key: string;
  readonly kind: AttentionKind;
  readonly priority: number;
  readonly ttl: number;
  point: Point;
  from: Point;
  to: Point | null;
  rect: Rect | null;
  born: number;
  updated: number;
  moved: number;
  // When the character got bored of it; it stays dull until it moves or is reported again.
  bored: number;
}

// The gaze holds a target at least this long, so it never flits.
const MIN_DWELL = 0.45;
// A static target stays interesting this long, then interest drains away.
const INTEREST_HOLD = 2.2;
const INTEREST_FADE = 2.4;
const BORED = 12;
const SWITCH_MARGIN = 1.2;
const OVERRIDE_PRIORITY = 30;
const VIEWER: Point = [0, 0.05];

const centre = (target: AttentionTarget): Point =>
  target.point ??
  (target.rect
    ? [target.rect.x + target.rect.width / 2, target.rect.y + target.rect.height / 2]
    : [0, 0]);

/**
 * Picks one thing to look at from everything reported, by priority and freshness, holds it,
 * gets bored of it, and keeps track of whether the user is around.
 */
export class Attention {
  private readonly targets = new Map<string, Tracked>();
  private current: Tracked | null = null;
  private currentSince = 0;
  private lastSwitch = -Infinity;
  private wander: { point: Point; until: number } | null = null;
  private origin: Point = [0, 0];
  private size = 56;
  private lastActive = 0;
  private awaySince: number | null = null;
  private nodLevel = 0;
  private lastKey = -Infinity;
  private expectantUntil = 0;
  private anonymous = 0;
  private wokeAt = -Infinity;

  private readonly random: () => number;
  private timings: AttentionTimings;

  constructor(random: () => number, timings: AttentionTimings = DEFAULT_TIMINGS) {
    this.random = random;
    this.timings = timings;
  }

  setTimings(timings: AttentionTimings) {
    this.timings = timings;
  }

  /** The character's centre, in the targets' coordinate space, and its size in the same units. */
  setOrigin(x: number, y: number, size: number) {
    this.origin = [x, y];
    this.size = size;
  }

  /** Reports something; returns true when the user's return should wake the character. */
  attend(target: AttentionTarget, now: number): boolean {
    const rule = ATTENTION_RULES[target.kind];
    const key = target.id ?? `${target.kind}:${(this.anonymous += 1)}`;
    const point = centre(target);
    const existing = this.targets.get(key);
    if (existing) {
      const moved = Math.hypot(point[0] - existing.point[0], point[1] - existing.point[1]) > 2;
      if (moved) existing.moved = now;
      existing.point = point;
      existing.rect = target.rect ?? null;
      existing.updated = now;
      if (target.to) {
        existing.from = point;
        existing.to = target.to;
        existing.born = now;
      }
    } else {
      this.targets.set(key, {
        key,
        kind: target.kind,
        priority: target.priority ?? rule.priority,
        ttl: target.ttl ?? rule.ttl,
        point,
        from: point,
        to: target.to ?? null,
        rect: target.rect ?? null,
        born: now,
        updated: now,
        moved: now,
        bored: -Infinity,
      });
    }
    if (target.kind === "typing") {
      if (now - this.lastKey < 0.7) this.nodLevel = Math.min(1, this.nodLevel + 0.5);
      this.lastKey = now;
    }
    if (!rule.user) return false;
    return this.markActive(now);
  }

  release(id: string) {
    this.targets.delete(id);
    if (this.current?.key === id) this.current = null;
  }

  /** The window or app gained or lost focus. */
  presence(present: boolean, now: number): boolean {
    if (!present) {
      this.awaySince ??= now;
      return false;
    }
    return this.markActive(now);
  }

  private markActive(now: number): boolean {
    const mood = this.restMood(now);
    const woke = mood === "drowsy" || mood === "dozing";
    this.lastActive = now;
    this.awaySince = null;
    if (woke) this.wokeAt = now;
    return woke;
  }

  /** The mood that comes from the user being away, before any target is considered. */
  restMood(now: number): AttentionMood | null {
    const { restless, drowsy, doze, awayDrowsy, awayDoze } = this.timings;
    if (this.awaySince !== null) {
      const away = now - this.awaySince;
      if (away >= awayDoze) return "dozing";
      if (away >= awayDrowsy) return "drowsy";
    }
    const idle = now - this.lastActive;
    if (idle >= doze) return "dozing";
    if (idle >= drowsy) return "drowsy";
    if (idle >= restless) return "restless";
    return null;
  }

  private gazeAt(point: Point): { gaze: Point; turn: number } {
    const dx = point[0] - this.origin[0];
    const dy = point[1] - this.origin[1];
    const distance = Math.hypot(dx, dy);
    if (distance < 1e-6) return { gaze: [0, 0], turn: 0 };
    const reach = Math.tanh(distance / (this.size * 1.4));
    const turn =
      Math.sign(dx) * smoothstep((Math.abs(dx) - this.size * 1.5) / (this.size * 6)) * 0.85;
    return { gaze: [(dx / distance) * reach, (dy / distance) * reach * 0.85], turn };
  }

  private score(target: Tracked, now: number): number {
    if (target.bored >= Math.max(target.updated, target.moved)) return 0;
    const freshness = 0.55 + 0.45 * Math.exp(-(now - Math.max(target.updated, target.moved)) / 1.5);
    let interest = 1;
    if (target === this.current && target.kind !== "prompt" && target.kind !== "hoverSelf") {
      const dwell = now - Math.max(this.currentSince, target.moved);
      interest = 1 - smoothstep((dwell - INTEREST_HOLD) / INTEREST_FADE);
    }
    return target.priority * freshness * interest;
  }

  /** Advances the attention to `now`; `focus` is the lowest priority the current state lets through. */
  update(now: number, seconds: number, focus: number, idleState: boolean): AttentionOutput {
    for (const [key, target] of this.targets) {
      if (now - target.updated > target.ttl) {
        this.targets.delete(key);
        if (target.kind === "typing") this.expectantUntil = now + 2.2;
        if (this.current?.key === key) this.current = null;
      }
    }
    this.nodLevel = Math.max(0, this.nodLevel - seconds * 2.5);

    let best: Tracked | null = null;
    let bestScore = 0;
    for (const target of this.targets.values()) {
      if (target.priority < focus) continue;
      const score = this.score(target, now);
      if (score > bestScore) {
        best = target;
        bestScore = score;
      }
    }
    const current = this.current;
    const currentScore =
      current && this.targets.has(current.key) && current.priority >= focus
        ? this.score(current, now)
        : 0;
    const dwell = now - this.lastSwitch;
    let saccade = false;
    if (best && best !== current) {
      const canSwitch =
        dwell >= MIN_DWELL ||
        (current !== null && best.priority >= current.priority + OVERRIDE_PRIORITY) ||
        current === null;
      if (canSwitch && bestScore > currentScore * SWITCH_MARGIN + 2) {
        this.current = best;
        this.currentSince = now;
        this.lastSwitch = now;
        this.wander = null;
        saccade = true;
      }
    }
    if (this.current && !this.targets.has(this.current.key)) this.current = null;
    if (this.current && this.current.priority < focus) this.current = null;
    if (
      this.current &&
      this.score(this.current, now) < BORED &&
      now - this.lastSwitch >= MIN_DWELL
    ) {
      // Bored: glance somewhere else for a moment, then let the state have the gaze back.
      this.current.bored = now;
      this.current = null;
      this.lastSwitch = now;
      const side = this.random() < 0.5 ? -1 : 1;
      this.wander = {
        point: [side * (0.55 + this.random() * 0.3), -0.25 + this.random() * 0.4],
        until: now + 0.7 + this.random() * 0.6,
      };
      saccade = true;
    }

    const restMood = idleState ? this.restMood(now) : null;
    let mood: AttentionMood | null = restMood === "restless" ? null : restMood;
    let gaze: Point | null = null;
    let turn = 0;
    const target = this.current;
    if (target) {
      const look = this.lookFor(target, now);
      gaze = look.gaze;
      turn = look.turn;
      if (target.kind === "hoverSelf") mood = now - target.born < 1.6 ? "shy" : null;
      else if (target.kind === "drop") mood = "excited";
    } else if (this.wander && now < this.wander.until) {
      gaze = this.wander.point;
    } else {
      this.wander = null;
    }
    if (mood === null && now < this.expectantUntil && (target === null || target.kind === "typing"))
      mood = "expectant";
    if (now - this.wokeAt < 1.5) mood = null;
    return { gaze, turn, saccade, mood, nod: this.nodLevel };
  }

  private lookFor(target: Tracked, now: number): { gaze: Point; turn: number } {
    switch (target.kind) {
      case "hoverSelf":
        return { gaze: VIEWER, turn: 0 };
      case "prompt": {
        // Look at what needs the user, then back at the user, and again.
        const phase = (now - target.born) % 2.6;
        return phase < 1.7 ? this.gazeAt(target.point) : { gaze: VIEWER, turn: 0 };
      }
      case "send": {
        if (target.to === null) return this.gazeAt(target.point);
        const u = smoothstep((now - target.born) / 0.7);
        return this.gazeAt([
          lerp(target.from[0], target.to[0], u),
          lerp(target.from[1], target.to[1], u),
        ]);
      }
      case "streaming": {
        if (target.rect === null) return this.gazeAt(target.point);
        // Read along the newest line of the text being written.
        const sweep = ((now - target.born) * 0.6) % 1;
        const rect = target.rect;
        return this.gazeAt([
          rect.x + rect.width * (0.15 + 0.7 * sweep),
          rect.y + Math.max(0, rect.height - 10),
        ]);
      }
      default:
        return this.gazeAt(target.point);
    }
  }

  /** True while a target, a glance or an unexpired report still needs the clock to run. */
  get engaged(): boolean {
    return (
      this.current !== null || this.wander !== null || this.nodLevel > 0.01 || this.targets.size > 0
    );
  }

  /** Seconds until the user's absence changes the mood, so a resting host knows when to wake. */
  nextMoodChange(now: number): number {
    const idle = now - this.lastActive;
    const { restless, drowsy, doze, awayDrowsy, awayDoze } = this.timings;
    const pending = [restless - idle, drowsy - idle, doze - idle];
    if (this.awaySince !== null) {
      const away = now - this.awaySince;
      pending.push(awayDrowsy - away, awayDoze - away);
    }
    const next = pending.filter((value) => value > 0);
    return next.length === 0 ? Infinity : clamp(Math.min(...next), 0, Infinity);
  }
}
