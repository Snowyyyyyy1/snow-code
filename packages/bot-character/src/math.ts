export const clamp = (value: number, min: number, max: number) =>
  value < min ? min : value > max ? max : value;

export const lerp = (from: number, to: number, t: number) => from + (to - from) * t;

export const smoothstep = (t: number) => {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
};

/** A CSS-style cubic Bézier timing function. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sampleX = (s: number) => ((ax * s + bx) * s + cx) * s;
  const sampleY = (s: number) => ((ay * s + by) * s + cy) * s;
  const slopeX = (s: number) => (3 * ax * s + 2 * bx) * s + cx;
  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let s = t;
    for (let index = 0; index < 6; index += 1) {
      const error = sampleX(s) - t;
      const slope = slopeX(s);
      if (Math.abs(error) < 1e-5 || Math.abs(slope) < 1e-6) break;
      s -= error / slope;
    }
    return sampleY(clamp(s, 0, 1));
  };
}

export const EASES = {
  linear: (t: number) => t,
  in: cubicBezier(0.5, 0, 0.9, 0.4),
  out: cubicBezier(0.15, 0.6, 0.35, 1),
  inOut: cubicBezier(0.55, 0, 0.35, 1),
  /** Ends past the target and comes back: an overshoot for pops and landings. */
  back: cubicBezier(0.3, 0, 0.25, 1.45),
  /** Leaves slowly, arrives hard: a strike or a slam. */
  snap: cubicBezier(0.7, 0, 0.95, 0.6),
  hold: (t: number) => (t < 1 ? 0 : 1),
} as const;

export type EaseName = keyof typeof EASES;

/** A sine wave with a given period in seconds. */
export const wave = (t: number, period: number, amplitude: number, phase = 0) =>
  amplitude * Math.sin(((t / period + phase) * Math.PI * 2) % (Math.PI * 2));

/**
 * A damped spring that follows a moving target. Underdamped settings overshoot and ring after
 * an abrupt stop, which is the follow-through a body has when it lands or halts.
 */
export class Spring {
  value: number;
  velocity = 0;
  private readonly frequency: number;
  private readonly damping: number;

  constructor(initial: number, frequency: number, damping: number) {
    this.value = initial;
    this.frequency = frequency;
    this.damping = damping;
  }

  /** Advances `seconds` towards `target`; a call may override the spring's frequency and damping. */
  step(
    target: number,
    seconds: number,
    frequency = this.frequency,
    damping = this.damping,
  ): number {
    const omega = 2 * Math.PI * frequency;
    const steps = Math.max(1, Math.ceil(seconds / (1 / 240)));
    const dt = seconds / steps;
    for (let index = 0; index < steps; index += 1) {
      const force = -omega * omega * (this.value - target) - 2 * damping * omega * this.velocity;
      this.velocity += force * dt;
      this.value += this.velocity * dt;
    }
    return this.value;
  }

  snap(value: number) {
    this.value = value;
    this.velocity = 0;
  }

  settled(target: number, epsilon = 1e-3) {
    return Math.abs(this.value - target) < epsilon && Math.abs(this.velocity) < epsilon * 10;
  }
}

/** A small seeded generator, so a character's fidgets replay the same way in tests and captures. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
