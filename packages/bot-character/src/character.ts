import {
  Attention,
  type AttentionMood,
  type AttentionTarget,
  type AttentionTimings,
} from "./attention.ts";
import { type Body, bodyFor } from "./bodies.ts";
import {
  EXPRESSIONS,
  type Expression,
  eyeAngle,
  eyePath,
  type FaceParams,
  mixFaces,
  mouthPath,
} from "./face.ts";
import { alignOutline, mixOutlines, num, smoothClosedPath } from "./geometry.ts";
import { type Detail, type Glyph, glyphFor } from "./glyphRegistry.ts";
import "./glyphs.ts";
import { clamp, EASES, hashSeed, lerp, seededRandom, smoothstep, Spring } from "./math.ts";
import {
  addClip,
  addOffset,
  blinkClip,
  type Channel,
  CHANNELS,
  type Clip,
  clipFace,
  evalTrack,
  type Pose,
  zeroPose,
} from "./motion.ts";
import { type Paint, paintFor } from "./palette.ts";
import type { SceneNode } from "./scene.ts";
import {
  FIDGETS,
  GLYPH_TIMING,
  loopStartOf,
  REACTIONS,
  type ReactionSpec,
  STATES,
  type StateSpec,
} from "./states.ts";
import type { CharacterEvent, CharacterLook, CharacterState, Point } from "./types.ts";

export type { AttentionKind, AttentionTarget, AttentionTimings, Rect } from "./attention.ts";
export { ATTENTION_KINDS, ATTENTION_RULES, DEFAULT_TIMINGS } from "./attention.ts";
export { CHARACTER_EVENTS, CHARACTER_STATES } from "./types.ts";
export type {
  CharacterColor,
  CharacterEvent,
  CharacterFrame,
  CharacterLook,
  CharacterOption,
  CharacterState,
} from "./types.ts";

/** Below this a character's motion is illegible: it rests, fills its box and only blinks. */
export const STILL_BELOW_PX = 28;

export interface CharacterOptions {
  readonly look: CharacterLook;
  readonly state?: CharacterState;
  readonly size: number;
  readonly still?: boolean;
  readonly reducedMotion?: boolean;
  /** Seeds fidgets and blinks, so one character replays the same way. */
  readonly seed?: string;
  readonly timings?: AttentionTimings;
}

type SpringSpec = readonly [frequency: number, damping: number];

// Underdamped springs between the authored pose and the drawn one: they lag a touch, overshoot
// and ring out after abrupt stops, which is the follow-through a soft body has.
const SPRINGS: Partial<Record<Channel, SpringSpec>> = {
  x: [3.2, 0.55],
  y: [7, 0.5],
  rot: [3, 0.38],
  stretch: [6.5, 0.3],
  scale: [5, 0.55],
  turn: [2.2, 0.75],
};
const SACCADE: SpringSpec = [16, 0.95];
const PURSUIT: SpringSpec = [4.5, 1];
const FACE_FADE = 0.28;
// How far a full gaze moves the eyes and the whole face, in body units: enough to read at 32px.
const EYE_TRAVEL_X = 0.15;
const EYE_TRAVEL_Y = 0.11;
const FACE_TRAVEL_X = 0.1;
const FACE_TRAVEL_Y = 0.07;
// How far a full body turn swings the face sideways, in body units.
const FACE_TURN = 0.22;
// The body's radius and ground line in the 100-unit view box: a resting Lumi fills 60% of it, centred.
const BODY_RADIUS = 30;
const GROUND = 80;
// Glyph eye seats are sized for eyes this long, the default face's.
const GLYPH_EYE_LENGTH = 0.34;
// How far below the eye pair the mouth sits, in face units.
const MOUTH_DROP = 0.3;
// How far from the body centre an eye's edge may travel, in body units.
const EYE_ROOM = 0.9;
const MOOD_FACE: Readonly<Record<AttentionMood, Expression | null>> = {
  shy: "content",
  excited: "joyful",
  expectant: "hopeful",
  restless: null,
  drowsy: "sleepy",
  dozing: "sleepy",
};

interface Previous {
  readonly state: CharacterState;
  readonly since: number;
  readonly glyph: string | null;
  readonly morph: number;
  readonly glyphT: number;
}

interface Shown {
  glyph: Glyph | null;
  glyphT: number;
  atViewer: number;
  blush: number;
}

const detailFor = (size: number): Detail => (size >= 80 ? "full" : size >= 44 ? "medium" : "small");
const DETAIL_RANK: Readonly<Record<Detail, number>> = { small: 0, medium: 1, full: 2 };

type Matrix = readonly [number, number, number, number, number, number];
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
const translate = (x: number, y: number): Matrix => [1, 0, 0, 1, x, y];
const rotate = (degrees: number): Matrix => {
  const angle = (degrees * Math.PI) / 180;
  return [Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle), 0, 0];
};
const skewX = (degrees: number): Matrix => [1, 0, Math.tan((degrees * Math.PI) / 180), 1, 0, 0];
const scale = (x: number, y: number): Matrix => [x, 0, 0, y, 0, 0];
const matrix = (m: Matrix) => `matrix(${m.map(num).join(" ")})`;

/** Where the glyph cycle stands `t` seconds into a state's loop. */
export function glyphCycle(t: number) {
  const { body, form, hold, back, firstAfter } = GLYPH_TIMING;
  const period = body + form + hold + back;
  const c = (t + body - firstAfter) % period;
  if (c < body) {
    // Gathers itself just before it changes: a squash and a squint.
    const gather = smoothstep((c - (body - 0.22)) / 0.22);
    return { morph: 0, t: 0, stretch: -0.07 * gather, lids: 0.3 * gather };
  }
  if (c < body + form) {
    const u = (c - body) / form;
    return { morph: EASES.back(u), t: c - body, stretch: 0.08 * Math.sin(u * Math.PI), lids: 0 };
  }
  if (c < body + form + hold) return { morph: 1, t: c - body, stretch: 0, lids: 0 };
  const u = (c - body - form - hold) / back;
  return {
    morph: 1 - EASES.inOut(u),
    t: c - body,
    stretch: 0.06 * Math.sin(u * Math.PI),
    lids: u > 0.75 ? 1 - (u - 0.75) / 0.25 : 0,
  };
}

/**
 * One character: a state, reactions, fidgets and attention composed into a pose each frame.
 * It is a pure model of time; hosts drive it with `step` and draw `scene()`.
 */
export class Character {
  private now = 0;
  private state: CharacterState;
  private stateSince = 0;
  private previous: Previous | null = null;
  private reaction: { readonly spec: ReactionSpec; readonly since: number } | null = null;
  private afterFace: { readonly face: Expression; readonly until: number } | null = null;
  private fidgetClip: { readonly clip: Clip; readonly since: number } | null = null;
  private blinkAt = -Infinity;
  private nextBlink: number;
  private faceFrom: FaceParams = EXPRESSIONS.neutral;
  private faceTo: Expression = "neutral";
  private faceSince = -Infinity;
  private readonly springs = new Map<Channel, Spring>();
  private gazeMode: "saccade" | "pursuit" = "pursuit";
  private saccadeUntil = 0;
  private attentionWeight = 0;
  private readonly random: () => number;
  private readonly attention: Attention;
  private readonly pose: Pose = zeroPose();
  private target: Pose = zeroPose();
  private shown: Shown = { glyph: null, glyphT: 0, atViewer: 0, blush: 0 };
  private body: Body;
  private paint: Paint;
  private size: number;
  private still: boolean;
  private reduced: boolean;
  private readonly aligned = new Map<string, ReadonlyArray<Point>>();
  private signature = "";
  private mood: AttentionMood | null = null;

  constructor(options: CharacterOptions) {
    this.random = seededRandom(hashSeed(options.seed ?? "character"));
    this.attention = new Attention(this.random, options.timings);
    this.state = options.state ?? "idle";
    this.body = bodyFor(options.look.shape);
    this.paint = paintFor(options.look.color);
    this.size = options.size;
    this.still = options.still ?? options.size < STILL_BELOW_PX;
    this.reduced = options.reducedMotion ?? false;
    this.nextBlink = 1.5 + this.random() * 2;
    for (const channel of CHANNELS) {
      const spec = SPRINGS[channel];
      if (spec) this.springs.set(channel, new Spring(0, spec[0], spec[1]));
    }
    this.springs.set("gx", new Spring(0, PURSUIT[0], PURSUIT[1]));
    this.springs.set("gy", new Spring(0, PURSUIT[0], PURSUIT[1]));
    // A character created at rest starts settled, so its first frame is already the still pose.
    if (STATES[this.state].rest !== undefined || this.quiet) {
      this.stateSince = -60;
      this.faceTo = this.faceAt(STATES[this.state], 60);
      this.faceFrom = EXPRESSIONS[this.faceTo];
    }
    this.step(0);
    this.settle();
  }

  private get quiet() {
    return this.still || this.reduced;
  }

  get currentState(): CharacterState {
    return this.state;
  }

  /** Seconds since the character was created, as `step` and `elapse` advanced it. */
  get time(): number {
    return this.now;
  }

  setState(state: CharacterState) {
    if (state === this.state) return;
    const glyph = this.shown.glyph;
    this.previous = {
      state: this.state,
      since: this.now,
      glyph: glyph?.id ?? null,
      morph: glyph ? this.pose.morph : 0,
      glyphT: this.shown.glyphT,
    };
    this.state = state;
    this.stateSince = this.now;
    this.fidgetClip = null;
    this.nextBlink = this.now + 1.2 + this.random() * 2;
  }

  setLook(look: CharacterLook) {
    this.body = bodyFor(look.shape);
    this.paint = paintFor(look.color);
    this.signature = "";
  }

  setSize(size: number, still?: boolean) {
    this.size = size;
    this.still = still ?? size < STILL_BELOW_PX;
    this.signature = "";
  }

  setReducedMotion(reduced: boolean) {
    this.reduced = reduced;
    this.signature = "";
  }

  /** Plays a one-shot reaction over the current state. */
  react(event: CharacterEvent | "wake") {
    this.reaction = { spec: REACTIONS[event], since: this.now };
    this.afterFace = null;
  }

  /** Reports something on screen. Ignored while still, since a still character does not look around. */
  attend(target: AttentionTarget) {
    if (this.still) return;
    if (this.attention.attend(target, this.now)) this.react("wake");
  }

  release(id: string) {
    this.attention.release(id);
  }

  /** The window or app gained (`true`) or lost focus. */
  presence(present: boolean) {
    if (this.attention.presence(present, this.now) && !this.still) this.react("wake");
  }

  setOrigin(x: number, y: number, size = this.size) {
    this.attention.setOrigin(x, y, size);
  }

  setTimings(timings: AttentionTimings) {
    this.attention.setTimings(timings);
  }

  /** Advances the clock without animating, for time spent resting while the host drew nothing. */
  elapse(seconds: number) {
    this.now += Math.max(0, seconds);
  }

  /** Starts a small move while resting; true when the character now needs stepping. */
  fidget(): boolean {
    if (this.reduced || this.animating) return false;
    // Below 28px a blink is the only move.
    this.fidgetClip = { clip: this.still ? blinkClip : this.pickFidget(), since: this.now };
    return true;
  }

  private pickFidget(): Clip {
    const spec = STATES[this.state];
    const mood = this.state === "idle" ? this.attention.restMood(this.now) : null;
    if (mood === "dozing") return FIDGETS.sigh;
    if (spec.nudge && this.random() < 0.5) return spec.nudge;
    const pick = this.random();
    const glanceShare = mood === "restless" ? 0.7 : 0.3;
    if (pick < 0.12) return FIDGETS.sigh;
    if (pick >= 0.12 + glanceShare) return blinkClip;
    const side = (this.random() < 0.5 ? -1 : 1) * (0.5 + this.random() * 0.3);
    return FIDGETS.glance(side, -0.2 + this.random() * 0.45, 0.6 + this.random() * 0.7);
  }

  /** False once the character has settled; a host can stop stepping until something changes. */
  get animating(): boolean {
    if (this.reaction !== null || this.fidgetClip !== null || this.previous !== null) return true;
    if (this.quiet) return this.afterFace !== null && this.now < this.afterFace.until;
    const spec = STATES[this.state];
    if (spec.rest === undefined || this.now - this.stateSince < spec.rest + 0.6) return true;
    if (this.attention.engaged || this.now - this.faceSince < FACE_FADE) return true;
    if (this.afterFace !== null && this.now < this.afterFace.until + FACE_FADE) return true;
    if (this.now - this.blinkAt < blinkClip.duration) return true;
    return !this.settled();
  }

  /** Seconds until the user's absence changes the resting mood, for hosts that sleep. */
  get nextMoodChange(): number {
    return this.state === "idle" ? this.attention.nextMoodChange(this.now) : Infinity;
  }

  private settled() {
    for (const [channel, spring] of this.springs) {
      if (!spring.settled(this.target[channel])) return false;
    }
    return true;
  }

  private settle() {
    for (const [channel, spring] of this.springs) spring.snap(this.target[channel]);
    for (const channel of CHANNELS) this.pose[channel] = this.target[channel];
    this.faceFrom = this.faceParams();
    this.faceSince = -Infinity;
  }

  /** Advances `seconds`; true when the drawing changed. */
  step(seconds: number): boolean {
    const dt = clamp(seconds, 0, 0.1);
    this.now += dt;
    this.target = this.quiet ? this.quietTarget(dt) : this.liveTarget(dt);
    for (const channel of CHANNELS) {
      const spring = this.springs.get(channel);
      if (spring === undefined || this.quiet) {
        this.pose[channel] = this.target[channel];
        spring?.snap(this.target[channel]);
        continue;
      }
      if (channel === "gx" || channel === "gy") {
        const [frequency, damping] = this.now < this.saccadeUntil ? SACCADE : PURSUIT;
        this.pose[channel] = spring.step(this.target[channel], dt, frequency, damping);
        continue;
      }
      this.pose[channel] = spring.step(this.target[channel], dt);
    }
    if (!this.quiet && this.settled())
      for (const [channel, spring] of this.springs) {
        spring.snap(this.target[channel]);
        this.pose[channel] = this.target[channel];
      }
    const next = this.drawSignature();
    const changed = next !== this.signature;
    this.signature = next;
    return changed;
  }

  private faceAt(spec: StateSpec, t: number): Expression {
    let face: Expression | "carry" = "carry";
    for (const [at, expression] of spec.arc) if (t >= at) face = expression;
    return face === "carry" ? this.faceTo : face;
  }

  private showFace(face: Expression) {
    if (face === this.faceTo) return;
    this.faceFrom = this.faceParams();
    this.faceTo = face;
    this.faceSince = this.now;
  }

  private faceParams(): FaceParams {
    const t = smoothstep((this.now - this.faceSince) / FACE_FADE);
    return mixFaces(this.faceFrom, EXPRESSIONS[this.faceTo], t);
  }

  private reactionFace(): Expression | null {
    if (this.reaction !== null) {
      const t = this.now - this.reaction.since;
      const { clip, after } = this.reaction.spec;
      if (t < clip.duration) return clipFace(clip, t);
      if (after) this.afterFace = { face: after[0], until: this.now + after[1] };
      this.reaction = null;
    }
    if (this.afterFace !== null && this.now < this.afterFace.until) return this.afterFace.face;
    return null;
  }

  /** Reduced motion and still frames: the state's face, its glyph formed, and nothing moving. */
  private quietTarget(dt: number): Pose {
    const spec = STATES[this.state];
    const pose = zeroPose();
    const reaction = this.reactionFace();
    this.showFace(this.still ? "neutral" : (reaction ?? spec.still));
    this.faceSince = -Infinity;
    const glyph = !this.still && spec.glyph ? (glyphFor(spec.glyph) ?? null) : null;
    pose.morph = glyph ? 1 : 0;
    this.shown = { glyph, glyphT: 0, atViewer: 0, blush: 0 };
    if (this.fidgetClip !== null) {
      const t = this.now - this.fidgetClip.since;
      if (t < this.fidgetClip.clip.duration)
        pose.lids += evalTrack(this.fidgetClip.clip.tracks.lids ?? [], t);
      else this.fidgetClip = null;
    }
    this.previous = null;
    if (this.reduced && !this.still) {
      // Only a small shift of the eyes survives reduced motion.
      const attention = this.attention.update(this.now, dt, spec.focus, false);
      if (attention.gaze) {
        pose.gx = attention.gaze[0] * 0.35;
        pose.gy = attention.gaze[1] * 0.35;
      }
    }
    return pose;
  }

  private liveTarget(dt: number): Pose {
    const spec = STATES[this.state];
    const tIn = this.now - this.stateSince;
    const pose = zeroPose();
    let face: Expression = this.faceAt(spec, tIn);
    if (spec.stance) addOffset(pose, spec.stance);
    if (spec.enter && tIn < spec.enter.duration) {
      addClip(pose, spec.enter, tIn);
      face = clipFace(spec.enter, tIn) ?? face;
    }
    const resting = spec.rest !== undefined && tIn >= spec.rest;
    const loopT = tIn - loopStartOf(spec);
    if (spec.loop && loopT > 0) {
      const fadeOut = spec.rest === undefined ? 1 : 1 - smoothstep((tIn - spec.rest) / 0.6);
      addOffset(pose, spec.loop(loopT), smoothstep(loopT / 0.5) * fadeOut);
      if (!resting) face = spec.loopFace?.(loopT) ?? face;
    }
    let glyph: Glyph | null = null;
    let glyphT = 0;
    if (spec.glyph && loopT > 0 && !resting) {
      const cycle = glyphCycle(loopT);
      pose.stretch += cycle.stretch;
      pose.lids += cycle.lids;
      if (cycle.morph > 0) {
        glyph = glyphFor(spec.glyph) ?? null;
        glyphT = cycle.t;
        pose.morph = cycle.morph;
        if (glyph?.motion) addOffset(pose, glyph.motion(glyphT), clamp(cycle.morph, 0, 1));
      }
    }
    if (this.previous !== null) {
      const since = this.now - this.previous.since;
      const exit = STATES[this.previous.state].exit;
      if (exit && since < exit.duration) addClip(pose, exit, since);
      if (this.previous.morph > 0 && since < GLYPH_TIMING.back && pose.morph === 0) {
        glyph = glyphFor(this.previous.glyph ?? "") ?? null;
        glyphT = this.previous.glyphT + since;
        pose.morph = this.previous.morph * (1 - EASES.inOut(since / GLYPH_TIMING.back));
      }
      if (since > Math.max(exit?.duration ?? 0, GLYPH_TIMING.back)) this.previous = null;
    }
    if (this.fidgetClip !== null) {
      const t = this.now - this.fidgetClip.since;
      if (t < this.fidgetClip.clip.duration) addClip(pose, this.fidgetClip.clip, t);
      else this.fidgetClip = null;
    }
    if (!resting && this.now >= this.nextBlink) {
      this.blinkAt = this.now;
      const double = this.random() < 0.15;
      this.nextBlink = this.now + (double ? 0.3 : 2.2 + this.random() * 3.3);
    }
    pose.lids += evalTrack(blinkClip.tracks.lids!, this.now - this.blinkAt);

    const attention = this.attention.update(this.now, dt, spec.focus, this.state === "idle");
    this.attentionWeight = clamp(this.attentionWeight + (attention.gaze ? dt * 6 : -dt * 3), 0, 1);
    if (attention.saccade) {
      this.saccadeUntil = this.now + 0.16;
      if (
        attention.gaze &&
        Math.hypot(attention.gaze[0] - this.pose.gx, attention.gaze[1] - this.pose.gy) > 0.9
      ) {
        // Big jumps of the eyes come with a blink, as they do in people.
        this.blinkAt = this.now;
      }
    }
    if (attention.gaze) {
      pose.gx = lerp(pose.gx, attention.gaze[0], this.attentionWeight);
      pose.gy = lerp(pose.gy, attention.gaze[1], this.attentionWeight);
      pose.turn = lerp(pose.turn, attention.turn, this.attentionWeight);
    }
    pose.y += attention.nod * 0.03;
    pose.rot += attention.nod * 2;
    let blush = 0;
    this.mood = attention.mood;
    switch (attention.mood) {
      case "shy":
        blush = 0.7;
        pose.stretch -= 0.03;
        pose.scale -= 0.02;
        break;
      case "excited":
        pose.y -= Math.abs(Math.sin(this.now * Math.PI * 2.4)) * 0.04;
        break;
      case "drowsy":
        pose.y += 0.02;
        pose.stretch -= 0.03;
        pose.lids += 0.25;
        break;
      case "dozing":
        pose.y += 0.035;
        pose.stretch -= 0.05;
        pose.rot += 3;
        pose.lids = 1;
        pose.gy = 0.3;
        break;
      default:
        break;
    }
    const moodFace = attention.mood ? MOOD_FACE[attention.mood] : null;
    if (moodFace) face = moodFace;

    let atViewer = 0;
    if (this.reaction !== null) {
      const t = this.now - this.reaction.since;
      const { clip } = this.reaction.spec;
      if (t < clip.duration) {
        addClip(pose, clip, t);
        const envelope = smoothstep(t / 0.15) * (1 - smoothstep((t - clip.duration + 0.3) / 0.3));
        if (this.reaction.spec.toBody) pose.morph *= 1 - envelope;
        if (this.reaction.spec.atViewer) atViewer = envelope;
      }
    }
    face = this.reactionFace() ?? face;
    if (atViewer > 0) {
      pose.gx = lerp(pose.gx, 0, atViewer);
      pose.gy = lerp(pose.gy, 0.05, atViewer);
      pose.turn = lerp(pose.turn, 0, atViewer);
    }
    this.showFace(face);
    this.shown = { glyph: pose.morph > 0.001 ? glyph : null, glyphT, atViewer, blush };
    return pose;
  }

  private drawSignature(): string {
    const values = CHANNELS.map((channel) => this.pose[channel].toFixed(3));
    const face = this.faceParams();
    const glyph = this.shown.glyph ? `${this.shown.glyph.id}@${this.shown.glyphT.toFixed(2)}` : "";
    return `${values.join(",")}|${Object.values(face)
      .map((value) => value.toFixed(3))
      .join(",")}|${glyph}|${this.shown.blush}`;
  }

  /** Debug and preview state: what the character is showing right now. */
  get snapshot() {
    return {
      state: this.state,
      secondsInState: this.now - this.stateSince,
      face: this.faceTo,
      glyph: this.shown.glyph?.id ?? null,
      morph: this.pose.morph,
      mood: this.mood,
      gaze: [this.pose.gx, this.pose.gy] as const,
      turn: this.pose.turn,
      animating: this.animating,
    };
  }

  private glyphPoints(glyph: Glyph): ReadonlyArray<Point> {
    const key = `${this.body.id}:${glyph.id}`;
    let points = this.aligned.get(key);
    if (points === undefined) {
      points = alignOutline(this.body.outline, glyph.points);
      this.aligned.set(key, points);
    }
    return points;
  }

  /** The current drawing. `idPrefix` keeps mask ids unique when several characters share a page. */
  scene(idPrefix = "character"): ReadonlyArray<SceneNode> {
    const pose = this.pose;
    const paint = this.paint;
    const detail = detailFor(this.size);
    const stretch = 1 + pose.stretch;
    const widen = 1 / Math.sqrt(Math.max(0.3, stretch));
    const grow = BODY_RADIUS * (1 + pose.scale);
    const xVelocity = this.springs.get("x")?.velocity ?? 0;
    const lean = this.quiet ? 0 : clamp(xVelocity * 8, -9, 9);
    const transform = [
      translate(50 + pose.x * BODY_RADIUS, GROUND + pose.y * BODY_RADIUS),
      rotate(pose.rot),
      skewX(lean),
      scale(grow * widen, grow * stretch),
      translate(0, -1),
    ].reduce(multiply);

    const glyph = this.shown.glyph;
    const morph = glyph ? pose.morph : 0;
    const outline = glyph
      ? mixOutlines(this.body.outline, this.glyphPoints(glyph), morph)
      : this.body.outline;
    const face = this.face(glyph, morph, detail);
    const holes = `${idPrefix}-face`;
    const solid: Array<SceneNode> = [
      { key: "silhouette", tag: "path", attrs: { d: smoothClosedPath(outline), fill: paint.body } },
    ];
    if (glyph) {
      solid.push({
        key: `detail-${glyph.id}`,
        tag: "g",
        attrs: { opacity: num(smoothstep((morph - 0.55) / 0.4)) },
        children: glyph.details({ t: this.shown.glyphT, paint, detail }),
      });
    }
    const bodyChildren: Array<SceneNode> = [
      { key: "solid", tag: "g", attrs: { mask: `url(#${holes})` }, children: solid },
    ];
    if (face.cheeks) bodyChildren.push(face.cheeks);
    return [
      {
        key: "defs",
        tag: "defs",
        attrs: {},
        children: [
          {
            key: "mask",
            tag: "mask",
            attrs: { id: holes },
            children: [
              {
                key: "keep",
                tag: "rect",
                attrs: { x: -4, y: -4, width: 8, height: 8, fill: "#fff" },
              },
              face.holes,
            ],
          },
        ],
      },
      { key: "body", tag: "g", attrs: { transform: matrix(transform) }, children: bodyChildren },
    ];
  }

  /**
   * The face in body units. Eyes and mouth are holes cut through the body, so the page shows
   * through them as in the app's Lumi; cheeks are paint on top.
   */
  private face(
    glyph: Glyph | null,
    morph: number,
    detail: Detail,
  ): { holes: SceneNode; cheeks: SceneNode | null } {
    const pose = this.pose;
    const paint = this.paint;
    const face = this.faceParams();
    const seat = this.body.face;
    let x = seat.x;
    let y = seat.y;
    let size = seat.scale;
    let alpha = 1;
    let lids = clamp(pose.lids, 0, 1);
    const eyesStay = glyph?.eyes && DETAIL_RANK[detail] >= DETAIL_RANK[glyph.eyesFrom ?? "small"];
    if (glyph && eyesStay && glyph.eyes) {
      const u = smoothstep(morph);
      x = lerp(x, glyph.eyes.x, u);
      y = lerp(y, glyph.eyes.y, u);
      // Glyph seats size eyes of the reference length, so every body's eyes fit a glyph alike.
      size = lerp(size, (glyph.eyes.scale * GLYPH_EYE_LENGTH) / seat.eyeLength, u);
    } else if (glyph) {
      alpha = 1 - smoothstep((morph - 0.2) / 0.35);
      lids = Math.max(lids, smoothstep((morph - 0.05) / 0.3));
    }
    const yVelocity = this.springs.get("y")?.velocity ?? 0;
    const drag = this.quiet ? 0 : clamp(-yVelocity * 0.035, -0.06, 0.06);
    const turn = clamp(pose.turn, -1, 1);
    const gx = clamp(pose.gx, -1, 1);
    const gy = clamp(pose.gy, -1, 1);
    const spread = 1 - 0.12 * Math.abs(turn);
    // Eye centres stay this far from the body centre, minus their half-width: a face that sits
    // near the edge (Lumi's looks up and right) only travels part of the way towards it.
    const reach = Math.min(
      ...seat.eyes.map((eye) => {
        const cx = x + eye.x * size;
        const cy = y + eye.y * size;
        const ox = turn * FACE_TURN + gx * (FACE_TRAVEL_X + EYE_TRAVEL_X * size);
        const oy = gy * (FACE_TRAVEL_Y + EYE_TRAVEL_Y * size);
        const limit = EYE_ROOM - (seat.eyeWidth / 2) * eye.width * size;
        const oo = ox * ox + oy * oy;
        const co = cx * ox + cy * oy;
        const room = cx * cx + cy * cy - limit * limit;
        if (oo < 1e-9 || (cx + ox) ** 2 + (cy + oy) ** 2 <= limit * limit) return 1;
        return clamp((-co + Math.sqrt(Math.max(0, co * co - oo * room))) / oo, 0, 1);
      }),
    );
    const lookX = gx * reach;
    const lookY = gy * reach;
    const swing = turn * reach;
    const weight = detail === "full" ? 1 : detail === "medium" ? 1.3 : 1.7;
    const holes: Array<SceneNode> = seat.eyes.map((eye, index) => {
      const side = index === 0 ? -1 : 1;
      return {
        key: side < 0 ? "eyeL" : "eyeR",
        tag: "path",
        attrs: {
          transform: `translate(${num(eye.x * spread + lookX * EYE_TRAVEL_X)} ${num(eye.y + lookY * EYE_TRAVEL_Y)}) rotate(${num(eyeAngle(face, side, eye.angle))})`,
          d: eyePath({
            face,
            side,
            gazeX: gx,
            gazeY: gy,
            lids,
            width: seat.eyeWidth,
            length: seat.eyeLength,
            narrow: eye.width,
          }),
          fill: "#000",
        },
      };
    });
    const mouthAlpha =
      face.mouthAlpha *
      (1 - morph) *
      (detail === "small" ? smoothstep((face.mouthAlpha - 0.5) / 0.3) : 1);
    if (mouthAlpha > 0.01) {
      // Below the eye pair's midpoint, square to the line between the eyes.
      const [left, right] = seat.eyes;
      const lean = Math.atan2(right.y - left.y, right.x - left.x);
      const mouthX = (left.x + right.x) / 2 - Math.sin(lean) * MOUTH_DROP;
      const mouthY = (left.y + right.y) / 2 + Math.cos(lean) * MOUTH_DROP;
      holes.push({
        key: "mouth",
        tag: "path",
        attrs: {
          transform: `translate(${num(mouthX + lookX * EYE_TRAVEL_X * 0.6 + swing * 0.05)} ${num(mouthY + lookY * 0.04)}) rotate(${num((lean * 180) / Math.PI)})`,
          d: mouthPath(face),
          fill: "#000",
          stroke: "#000",
          "stroke-width": num(0.05 * weight),
          "stroke-linejoin": "round",
          opacity: num(mouthAlpha),
        },
      });
    }
    const transform = `translate(${num(x + swing * FACE_TURN + lookX * FACE_TRAVEL_X)} ${num(y + lookY * FACE_TRAVEL_Y + drag)}) scale(${num(size)})`;
    const blush = Math.max(face.blush, this.shown.blush) * (1 - morph);
    let cheeks: SceneNode | null = null;
    if (blush > 0.01 && detail !== "small") {
      cheeks = {
        key: "cheeks",
        tag: "g",
        attrs: { transform, opacity: num(blush * 0.5) },
        children: seat.eyes.map((eye, index) => ({
          key: index === 0 ? "cheekL" : "cheekR",
          tag: "ellipse",
          attrs: {
            cx: num(eye.x * spread + (index === 0 ? -0.12 : 0.12) * eye.width),
            cy: num(eye.y + seat.eyeLength * 0.6),
            rx: num(0.1 * eye.width),
            ry: 0.055,
            fill: paint.blush,
          },
        })),
      };
    }
    return {
      holes: { key: "face", tag: "g", attrs: { transform, opacity: num(alpha) }, children: holes },
      cheeks,
    };
  }
}
