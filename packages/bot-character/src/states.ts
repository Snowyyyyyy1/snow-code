import type { Expression } from "./face.ts";
import { wave } from "./math.ts";
import { type Clip, evalTrack, k, type Key, type PoseOffset } from "./motion.ts";
import type { CharacterEvent, CharacterState } from "./types.ts";

/**
 * One state's emotional arc in three parts. `enter` plays as the state begins (开始), `loop`
 * and the glyph cycle run while it lasts (进行), and `exit` plays over the next state's start as
 * it ends (结束). `arc` changes the face the longer the state lasts.
 */
export interface StateSpec {
  readonly enter?: Clip;
  readonly exit?: Clip;
  /** Continuous motion while the state lasts, from `t` = 0 at the loop's start. */
  readonly loop?: (t: number) => PoseOffset;
  /** A face the loop shows at some moments, over the arc. */
  readonly loopFace?: (t: number) => Expression | null;
  /** The stance the state holds, resting or not. */
  readonly stance?: PoseOffset;
  /** From each `at` seconds into the state, the face shows this; `carry` keeps the face it had. */
  readonly arc: ReadonlyArray<readonly [at: number, face: Expression | "carry"]>;
  /** The glyph the body turns into and back from while the state lasts. */
  readonly glyph?: string;
  /** Seconds after which the state settles and stops moving; unset, it keeps moving. */
  readonly rest?: number;
  /** A small action a resting state plays now and then to keep asking. */
  readonly nudge?: Clip;
  /** The lowest attention priority that may pull the gaze away from this state's work. */
  readonly focus: number;
  /** The face shown with reduced motion, where the arc does not play. */
  readonly still: Expression;
}

export interface ReactionSpec {
  readonly clip: Clip;
  /** The face that lingers once the clip ends, and for how long. */
  readonly after?: readonly [face: Expression, seconds: number];
  /** Looks straight at the user while it plays. */
  readonly atViewer?: boolean;
  /** Turns a glyph back into the body while it plays. */
  readonly toBody?: boolean;
}

/** One bounce: lifts `height` and lands with a squash, `period` seconds a bounce. */
const bounce = (t: number, period: number, height: number): PoseOffset => {
  const phase = (t / period) % 1;
  return {
    y: -height * Math.sin(phase * Math.PI),
    stretch: -height * 1.3 * Math.cos(phase * Math.PI * 2),
  };
};

const breath = (t: number, depth = 0.014): PoseOffset => ({ stretch: wave(t, 3.2, depth) });

const sum = (...offsets: ReadonlyArray<PoseOffset>): PoseOffset => {
  const result: Record<string, number> = {};
  for (const offset of offsets) {
    for (const [channel, value] of Object.entries(offset))
      result[channel] = (result[channel] ?? 0) + (value ?? 0);
  }
  return result;
};

/** Looping keyframes: a clip's tracks replayed every `period` seconds. */
const cycle =
  (period: number, tracks: Partial<Record<keyof PoseOffset, ReadonlyArray<Key>>>) =>
  (t: number): PoseOffset => {
    const local = t % period;
    const result: Record<string, number> = {};
    for (const [channel, keys] of Object.entries(tracks)) result[channel] = evalTrack(keys!, local);
    return result;
  };

/** A gaze that holds one point, then jumps to the next: the eyes saccade, never drift. */
const lookAround =
  (points: ReadonlyArray<readonly [number, number]>, hold: number) =>
  (t: number): PoseOffset => {
    const [gx, gy] = points[Math.floor(t / hold) % points.length]!;
    return { gx, gy };
  };

const BUSY = 45;

const settle: Clip = {
  duration: 0.5,
  tracks: { stretch: [k(0, 0.04), k(0.2, -0.03), k(0.5, 0, "out")] },
};

const lookUp: Clip = {
  duration: 0.55,
  tracks: {
    y: [k(0, 0), k(0.14, 0.025), k(0.42, -0.035, "out"), k(0.55, 0)],
    stretch: [k(0, 0), k(0.14, -0.06), k(0.42, 0.05, "out"), k(0.55, 0)],
  },
};

/** "Let's go": a squash, a small rise, back down. Shared start of every work state. */
const getGoing: Clip = {
  duration: 0.55,
  tracks: {
    y: [k(0, 0), k(0.12, 0.02), k(0.32, -0.06, "out"), k(0.55, 0, "in")],
    stretch: [k(0, 0), k(0.12, -0.08), k(0.32, 0.06, "out"), k(0.55, 0)],
  },
};

const unwind: Clip = {
  duration: 0.4,
  tracks: {
    stretch: [k(0, 0.04), k(0.18, -0.03), k(0.4, 0, "out")],
    lids: [k(0, 0), k(0.08, 1, "in"), k(0.14, 1), k(0.26, 0, "out")],
  },
};

const ahaExit: Clip = {
  duration: 0.4,
  tracks: {
    y: [k(0, 0), k(0.12, -0.04, "out"), k(0.4, 0)],
    lids: [k(0.05, 0), k(0.1, 1, "in"), k(0.14, 1), k(0.26, 0, "out")],
  },
};

interface WorkRecipe {
  readonly glyph: string;
  readonly arc: StateSpec["arc"];
  readonly loop: (t: number) => PoseOffset;
  readonly loopFace?: StateSpec["loopFace"];
  readonly still: Expression;
}

/** A work state: gets going, alternates its own body motion with its glyph, unwinds. */
const work = (recipe: WorkRecipe): StateSpec => ({
  enter: getGoing,
  exit: unwind,
  focus: BUSY,
  glyph: recipe.glyph,
  arc: recipe.arc,
  loop: (t) => sum(breath(t), recipe.loop(t)),
  ...(recipe.loopFace ? { loopFace: recipe.loopFace } : {}),
  still: recipe.still,
});

export const STATES: Readonly<Record<CharacterState, StateSpec>> = {
  idle: {
    enter: settle,
    arc: [
      [0, "carry"],
      [1.2, "neutral"],
    ],
    rest: 1.4,
    focus: 0,
    still: "neutral",
  },
  thinking: {
    enter: lookUp,
    exit: ahaExit,
    focus: BUSY,
    arc: [
      [0, "curious"],
      [3, "pondering"],
      [9, "focused"],
    ],
    loop: (t) =>
      sum(
        breath(t),
        { rot: wave(t, 3.4, 3), y: wave(t, 1.7, 0.012) },
        lookAround(
          [
            [0.45, -0.55],
            [-0.4, -0.5],
            [0.1, -0.6],
          ],
          2.2,
        )(t),
      ),
    still: "pondering",
  },
  working: {
    enter: getGoing,
    exit: unwind,
    focus: BUSY,
    arc: [
      [0, "focused"],
      [6, "determined"],
    ],
    loop: (t) => sum(bounce(t, 0.9, 0.025), { gy: 0.25, gx: wave(t, 2.7, 0.25) }),
    still: "focused",
  },
  browsing: work({
    glyph: "globe",
    arc: [
      [0, "curious"],
      [4, "scanning"],
    ],
    loop: lookAround(
      [
        [0.6, -0.1],
        [-0.55, 0],
        [0.3, 0.2],
      ],
      1.1,
    ),
    still: "curious",
  }),
  searching: work({
    glyph: "magnifier",
    arc: [
      [0, "focused"],
      [5, "determined"],
    ],
    loop: (t) => ({ rot: wave(t, 2.2, 3), gx: wave(t, 2.2, 0.6), gy: 0.15 }),
    still: "focused",
  }),
  reading: work({
    glyph: "book",
    arc: [[0, "scanning"]],
    // Eyes run along a line, snap back to the next one.
    loop: (t) => ({
      gx: -0.55 + ((t % 1.1) / 1.1) * 1.1,
      gy: 0.15 + 0.12 * Math.floor((t % 3.3) / 1.1),
    }),
    still: "scanning",
  }),
  viewing: work({
    glyph: "picture",
    arc: [
      [0, "attentive"],
      [3, "curious"],
    ],
    loop: (t) => ({ scale: 0.025, gx: wave(t, 3.6, 0.3), gy: 0.1 }),
    still: "attentive",
  }),
  editing: work({
    glyph: "pencil",
    arc: [
      [0, "focused"],
      [5, "determined"],
    ],
    loop: cycle(0.7, {
      y: [k(0, 0), k(0.1, 0.02, "out"), k(0.35, 0)],
      rot: [k(0, 0), k(0.1, 2), k(0.35, 0)],
      gy: [k(0, 0.3)],
    }),
    still: "focused",
  }),
  testing: work({
    glyph: "flask",
    arc: [
      [0, "focused"],
      [5, "hopeful"],
    ],
    loop: (t) => sum(bounce(t, 1.6, 0.015), { gy: 0.1 }),
    still: "focused",
  }),
  building: work({
    glyph: "hammer",
    arc: [
      [0, "determined"],
      [6, "effort"],
    ],
    loop: cycle(1.05, {
      stretch: [k(0, 0), k(0.6, 0.04), k(0.7, -0.06, "snap"), k(1.05, 0)],
      y: [k(0, 0), k(0.6, -0.02), k(0.7, 0.01, "snap"), k(1.05, 0)],
    }),
    still: "determined",
  }),
  committing: work({
    glyph: "commit",
    arc: [
      [0, "focused"],
      [3, "proud"],
    ],
    loop: cycle(1.3, {
      y: [k(0, 0), k(0.9, 0), k(1.05, 0.03, "out"), k(1.3, 0)],
      rot: [k(0.9, 0), k(1.05, 3), k(1.3, 0)],
    }),
    still: "proud",
  }),
  operating: work({
    glyph: "device",
    arc: [[0, "focused"]],
    loop: (t) => ({ gy: 0.4, gx: wave(t, 2.4, 0.2), rot: wave(t, 2.4, 1.5) }),
    still: "focused",
  }),
  delegating: work({
    glyph: "plane",
    arc: [
      [0, "determined"],
      [3, "content"],
    ],
    loop: (t) => ({ gx: 0.6, turn: 0.3, rot: wave(t, 1.8, 2) }),
    still: "determined",
  }),
  recalling: {
    enter: lookUp,
    exit: ahaExit,
    focus: BUSY,
    arc: [
      [0, "pondering"],
      [2.5, "curious"],
      [5, "pondering"],
    ],
    loop: (t) =>
      sum(
        breath(t),
        { rot: wave(t, 2.8, 2.5), x: wave(t, 2.8, 0.03) },
        lookAround(
          [
            [-0.55, -0.5],
            [-0.2, -0.65],
            [-0.6, -0.3],
          ],
          1.4,
        )(t),
      ),
    // Every few seconds it seems to find something.
    loopFace: (t) => (t % 3.6 > 2.9 ? "surprised" : null),
    still: "pondering",
  },
  remembering: {
    enter: getGoing,
    exit: unwind,
    focus: BUSY,
    arc: [[0, "focused"]],
    // Three nods over a note, then a pleased look up.
    loop: cycle(2.6, {
      rot: [
        k(0, 0),
        k(0.25, 8),
        k(0.45, 3),
        k(0.7, 9),
        k(0.9, 3),
        k(1.15, 9),
        k(1.5, -3, "out"),
        k(2.1, 0),
      ],
      gy: [k(0, 0), k(0.25, 0.5), k(1.2, 0.5), k(1.5, -0.2), k(2.1, 0)],
    }),
    loopFace: (t) => (t % 2.6 > 1.4 && t % 2.6 < 2.3 ? "proud" : null),
    still: "focused",
  },
  consulting: {
    enter: {
      duration: 0.6,
      tracks: { rot: [k(0, 0), k(0.4, -7, "back")], x: [k(0, 0), k(0.4, -0.05)] },
    },
    exit: unwind,
    focus: BUSY,
    stance: { rot: -7, x: -0.05, gx: -0.6, turn: -0.35 },
    arc: [[0, "listening"]],
    loop: cycle(2.8, {
      y: [k(0, 0), k(2.2, 0), k(2.4, 0.03, "out"), k(2.8, 0)],
      rot: [k(0, 0), k(2.2, 0), k(2.5, -3), k(2.8, 0)],
    }),
    still: "listening",
  },
  handingOff: {
    enter: {
      duration: 1.5,
      tracks: {
        rot: [k(0, 0), k(0.35, -10, "out"), k(0.72, 12, "snap"), k(1.2, 0, "back")],
        x: [k(0, 0), k(0.35, -0.08, "out"), k(0.72, 0.14, "snap"), k(1.3, 0)],
        stretch: [k(0, 0), k(0.35, -0.08), k(0.7, 0.08), k(0.95, -0.04), k(1.3, 0)],
        gx: [k(0, 0), k(0.3, -0.6), k(0.7, 0.8), k(1.4, 0.2)],
      },
      faces: [
        [0, "determined"],
        [0.85, "happy"],
      ],
    },
    exit: unwind,
    focus: BUSY,
    arc: [
      [0, "determined"],
      [1.5, "content"],
    ],
    rest: 2.2,
    still: "content",
  },
  needsApproval: {
    enter: {
      duration: 0.8,
      tracks: {
        y: [k(0, 0), k(0.1, 0.02), k(0.3, -0.08, "out"), k(0.55, 0, "in")],
        stretch: [k(0, 0), k(0.1, -0.08), k(0.3, 0.08), k(0.55, -0.1), k(0.8, 0)],
      },
    },
    exit: settle,
    focus: 0,
    arc: [[0, "hopeful"]],
    loop: (t) => ({ y: wave(t, 1.2, 0.012), rot: wave(t, 2.4, 2) }),
    rest: 5,
    nudge: {
      duration: 0.9,
      tracks: {
        y: [
          k(0, 0),
          k(0.15, -0.05, "out"),
          k(0.3, 0, "in"),
          k(0.45, -0.03, "out"),
          k(0.6, 0, "in"),
        ],
        stretch: [k(0, 0), k(0.15, 0.05), k(0.3, -0.06), k(0.45, 0.03), k(0.6, -0.03), k(0.9, 0)],
      },
    },
    still: "hopeful",
  },
  needsAnswer: {
    enter: {
      duration: 0.9,
      tracks: {
        rot: [k(0, 0), k(0.4, -8, "back"), k(0.9, -6)],
        scale: [k(0, 0), k(0.3, 0.03, "out"), k(0.9, 0.01)],
      },
    },
    exit: settle,
    focus: 0,
    stance: { rot: -6 },
    arc: [
      [0, "curious"],
      [2.5, "attentive"],
    ],
    loop: (t) => ({ rot: wave(t, 3, 1.5) }),
    rest: 5,
    nudge: {
      duration: 1.1,
      tracks: {
        rot: [k(0, 0), k(0.45, 12, "back"), k(1.1, 0)],
        lids: [k(0.4, 0), k(0.46, 1), k(0.52, 1), k(0.62, 0)],
      },
    },
    still: "attentive",
  },
  failed: {
    enter: {
      duration: 1.6,
      tracks: {
        y: [k(0, 0), k(0.08, -0.05, "out"), k(0.3, 0, "in")],
        x: [k(0, 0), k(0.1, 0.05), k(0.2, -0.05), k(0.3, 0.04), k(0.4, -0.03), k(0.5, 0)],
        stretch: [k(0, 0), k(0.08, 0.06), k(0.3, -0.08), k(0.6, 0)],
      },
      faces: [
        [0, "wince"],
        [0.9, "sad"],
      ],
    },
    exit: settle,
    focus: 0,
    stance: { y: 0.03, stretch: -0.05, gy: 0.3 },
    arc: [[0, "sad"]],
    rest: 2,
    nudge: { duration: 2, tracks: { stretch: [k(0, 0), k(0.7, 0.035), k(1.5, -0.025), k(2, 0)] } },
    still: "sad",
  },
  arrived: {
    enter: {
      duration: 1.3,
      tracks: {
        y: [k(0, 0), k(0.18, 0.03), k(0.45, -0.38, "out"), k(0.7, 0, "in")],
        stretch: [
          k(0, 0),
          k(0.18, -0.14),
          k(0.3, 0.14, "out"),
          k(0.62, 0.05),
          k(0.72, -0.16, "snap"),
          k(1.0, 0, "back"),
        ],
      },
      faces: [
        [0, "surprised"],
        [0.7, "determined"],
      ],
    },
    focus: BUSY,
    arc: [
      [0, "surprised"],
      [0.7, "determined"],
    ],
    rest: 1.3,
    still: "determined",
  },
  finished: {
    enter: {
      duration: 1.3,
      tracks: {
        y: [k(0, 0), k(0.12, 0.02), k(0.36, -0.22, "out"), k(0.6, 0, "in")],
        stretch: [
          k(0, 0),
          k(0.12, -0.08),
          k(0.24, 0.09, "out"),
          k(0.55, 0.03),
          k(0.63, -0.1, "snap"),
          k(0.85, 0, "back"),
        ],
        rot: [k(0.7, 0), k(0.85, 5), k(1.0, -4), k(1.15, 2), k(1.3, 0)],
      },
      faces: [[0, "joyful"]],
    },
    focus: 0,
    arc: [
      [0, "joyful"],
      [1.2, "content"],
    ],
    rest: 1.4,
    still: "happy",
  },
};

export const REACTIONS: Readonly<Record<CharacterEvent | "wake", ReactionSpec>> = {
  testPassed: {
    clip: {
      duration: 1.1,
      tracks: {
        stretch: [
          k(0, 0),
          k(0.15, 0.04),
          k(0.45, -0.07),
          k(0.62, 0.06, "out"),
          k(0.85, -0.03),
          k(1.1, 0),
        ],
        y: [k(0, 0), k(0.45, 0.02), k(0.62, -0.08, "out"), k(0.85, 0, "in")],
      },
      faces: [
        [0, "relieved"],
        [0.55, "happy"],
      ],
    },
    after: ["content", 2],
  },
  testFailed: {
    clip: {
      duration: 1,
      tracks: {
        y: [k(0, 0), k(0.06, -0.04, "out"), k(0.25, 0)],
        x: [k(0, 0), k(0.08, 0.05), k(0.16, -0.05), k(0.24, 0.035), k(0.32, -0.02), k(0.45, 0)],
        stretch: [k(0, 0), k(0.06, 0.05), k(0.2, -0.07), k(0.5, 0)],
        rot: [k(0, 0), k(0.1, -4), k(0.5, 0)],
      },
      faces: [
        [0, "wince"],
        [0.6, "worried"],
      ],
    },
    after: ["worried", 2.5],
  },
  resultReturned: {
    clip: {
      duration: 1.1,
      tracks: {
        y: [k(0, 0), k(0.1, 0.02), k(0.3, -0.06, "out"), k(0.5, 0, "in")],
        stretch: [k(0, 0), k(0.1, -0.05), k(0.3, 0.05), k(0.5, -0.04), k(0.7, 0)],
      },
      faces: [
        [0, "surprised"],
        [0.45, "content"],
      ],
    },
    after: ["content", 1.5],
    toBody: true,
  },
  userReplied: {
    clip: {
      duration: 1.2,
      tracks: {
        scale: [k(0, 0), k(0.3, 0.04, "out"), k(1, 0.02), k(1.2, 0)],
        y: [k(0, 0), k(0.3, -0.02), k(1.2, 0)],
        lids: [k(0.6, 0), k(0.66, 1, "in"), k(0.72, 1), k(0.84, 0, "out")],
      },
      faces: [
        [0, "attentive"],
        [0.75, "content"],
      ],
    },
    atViewer: true,
    toBody: true,
  },
  wake: {
    clip: {
      duration: 1.4,
      tracks: {
        y: [k(0, 0), k(0.08, -0.1, "out"), k(0.35, 0, "in")],
        stretch: [k(0, 0), k(0.08, 0.1), k(0.35, -0.1), k(0.55, 0)],
        rot: [k(0.6, 0), k(0.75, 6), k(0.9, -6), k(1.05, 4), k(1.2, 0)],
      },
      faces: [
        [0, "surprised"],
        [0.55, "happy"],
      ],
    },
    atViewer: true,
    toBody: true,
  },
};

/** Fidgets a resting character plays. */
export const FIDGETS = {
  sigh: {
    duration: 2,
    tracks: { stretch: [k(0, 0), k(0.7, 0.035), k(1.5, -0.02), k(2, 0)] },
  } satisfies Clip,
  glance: (side: number, up: number, hold: number): Clip => ({
    duration: hold + 0.3,
    tracks: {
      gx: [k(0, 0), k(0.1, side, "out"), k(hold, side), k(hold + 0.15, 0)],
      gy: [k(0, 0), k(0.1, up, "out"), k(hold, up), k(hold + 0.15, 0)],
      turn: [k(0, 0), k(0.3, side * 0.25), k(hold, side * 0.25), k(hold + 0.3, 0)],
    },
  }),
};

/** The glyph cycle: body for `BODY` seconds, form, hold the glyph, return. */
export const GLYPH_TIMING = {
  body: 2.2,
  form: 0.5,
  hold: 2.6,
  back: 0.45,
  firstAfter: 0.7,
} as const;

export const loopStartOf = (spec: StateSpec) => (spec.enter ? spec.enter.duration * 0.7 : 0);
