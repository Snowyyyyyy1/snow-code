import type { BotAvatarState } from "@t3tools/client-runtime/bot-activity";
import { describe, expect, it } from "vite-plus/test";

import { migrateLook } from "./catalog.ts";
import { Character, CHARACTER_STATES, type CharacterState } from "./character.ts";
import { glyphFor, registerGlyph } from "./glyphRegistry.ts";
import { type SceneNode, sceneToSvg } from "./scene.ts";

const WORK_STATES = [
  "browsing",
  "searching",
  "reading",
  "viewing",
  "editing",
  "testing",
  "building",
  "committing",
  "operating",
  "delegating",
] as const satisfies ReadonlyArray<CharacterState>;

// The app's avatar states and the engine's must stay the same set.
const fromApp = (state: BotAvatarState): CharacterState => state;
const toApp = (state: CharacterState): BotAvatarState => state;

const LUMI = { shape: "blob", color: "blue" } as const;

const run = (character: Character, seconds: number) => {
  for (let t = 0; t < seconds; t += 1 / 30) character.step(1 / 30);
};

const draw = (character: Character) => sceneToSvg(character.scene("t"), 96);

/** Steps until `check` holds, up to `limit` seconds; returns the seconds it took, or null. */
const until = (character: Character, check: () => boolean, limit = 10) => {
  for (let t = 0; t < limit; t += 1 / 30) {
    if (check()) return t;
    character.step(1 / 30);
  }
  return null;
};

describe("Character", () => {
  it("covers every avatar state the app sends", () => {
    expect(CHARACTER_STATES.map(toApp).map(fromApp)).toEqual([...CHARACTER_STATES]);
    expect(CHARACTER_STATES).toHaveLength(22);
  });

  it("turns into each work state's glyph and back into the body", () => {
    for (const state of WORK_STATES) {
      const character = new Character({ look: LUMI, size: 96, seed: state });
      character.setState(state);
      expect(
        until(character, () => character.snapshot.morph >= 0.99),
        state,
      ).not.toBeNull();
      const glyph = character.snapshot.glyph;
      expect(glyph, state).not.toBeNull();
      expect(glyphFor(glyph!), state).toBeDefined();
      expect(
        until(character, () => character.snapshot.glyph === null),
        state,
      ).not.toBeNull();
    }
  });

  it("returns a formed glyph to the body when the state changes", () => {
    const character = new Character({ look: LUMI, size: 96 });
    character.setState("searching");
    until(character, () => character.snapshot.morph >= 0.99);
    character.setState("idle");
    const seconds = until(character, () => character.snapshot.glyph === null, 2);
    expect(seconds).not.toBeNull();
    expect(seconds!).toBeLessThan(0.6);
  });

  it("settles when it rests and keeps moving while busy", () => {
    const resting = new Character({ look: LUMI, size: 56 });
    resting.setState("thinking");
    run(resting, 2);
    resting.setState("idle");
    expect(until(resting, () => !resting.animating, 6)).not.toBeNull();
    expect(resting.step(1 / 30)).toBe(false);

    const busy = new Character({ look: LUMI, size: 56 });
    busy.setState("working");
    run(busy, 20);
    expect(busy.animating).toBe(true);
  });

  it("starts at rest without playing anything", () => {
    const character = new Character({ look: LUMI, size: 56 });
    expect(character.animating).toBe(false);
  });

  it("rests with only its eyes, and shows a mouth and cheeks when it reacts", () => {
    const parts = (character: Character) => {
      const keys = new Set<string>();
      const walk = (nodes: ReadonlyArray<SceneNode>) => {
        for (const node of nodes) {
          keys.add(node.key);
          walk(node.children ?? []);
        }
      };
      walk(character.scene());
      return keys;
    };
    const character = new Character({ look: LUMI, size: 160 });
    character.setState("finished");
    run(character, 6);
    character.setState("idle");
    run(character, 4);
    expect(character.animating).toBe(false);
    expect([...parts(character)].filter((key) => ["mouth", "cheeks"].includes(key))).toEqual([]);
    character.react("testPassed");
    run(character, 0.3);
    expect(parts(character).has("mouth")).toBe(true);
    expect(parts(character).has("cheeks")).toBe(true);
  });

  it("keeps its eyes inside the body when it looks towards the edge they sit near", () => {
    const character = new Character({ look: LUMI, size: 160 });
    character.setOrigin(100, 100, 160);
    character.attend({ kind: "notice", point: [900, -700], ttl: 10 });
    run(character, 0.6);
    const numbers = (text: string) => (text.match(/-?[\d.]+/g) ?? []).map(Number);
    const find = (nodes: ReadonlyArray<SceneNode>, key: string): SceneNode | undefined => {
      for (const node of nodes) {
        if (node.key === key) return node;
        const inner = find(node.children ?? [], key);
        if (inner) return inner;
      }
      return undefined;
    };
    const scene = character.scene();
    const [faceX, faceY, faceScale] = numbers(String(find(scene, "face")!.attrs.transform));
    const [eyeX, eyeY] = numbers(String(find(scene, "eyeR")!.attrs.transform));
    expect(character.snapshot.gaze[0]).toBeGreaterThan(0.5);
    expect(Math.hypot(faceX! + faceScale! * eyeX!, faceY! + faceScale! * eyeY!)).toBeLessThan(0.86);
  });

  it("replays the same way for the same seed", () => {
    const a = new Character({ look: LUMI, size: 96, seed: "same" });
    const b = new Character({ look: LUMI, size: 96, seed: "same" });
    for (const character of [a, b]) {
      character.setState("building");
      run(character, 3.3);
      character.react("testPassed");
      run(character, 0.4);
    }
    expect(draw(a)).toBe(draw(b));
  });

  it("draws finite numbers in every state", () => {
    for (const state of CHARACTER_STATES) {
      const character = new Character({ look: LUMI, size: 160 });
      character.setState(state);
      for (const at of [0.2, 2, 4.5]) {
        run(character, at);
        expect(draw(character), state).not.toMatch(/NaN|Infinity/);
      }
    }
  });

  it("holds a still frame with reduced motion, glyph formed", () => {
    const character = new Character({ look: LUMI, size: 96, reducedMotion: true });
    character.setState("testing");
    character.step(1 / 30);
    const first = draw(character);
    expect(character.snapshot.glyph).toBe("flask");
    run(character, 5);
    expect(draw(character)).toBe(first);
    expect(character.animating).toBe(false);
  });

  it("only blinks below 28px and ignores the screen", () => {
    const character = new Character({ look: LUMI, size: 24 });
    const rest = draw(character);
    character.attend({ kind: "pointer", point: [500, 0] });
    run(character, 1);
    expect(draw(character)).toBe(rest);
    expect(character.fidget()).toBe(true);
    run(character, 0.08);
    expect(draw(character)).not.toBe(rest);
    run(character, 1);
    expect(draw(character)).toBe(rest);
  });

  it("reacts to results with a face that lingers, then lets go", () => {
    const character = new Character({ look: LUMI, size: 96 });
    character.setState("testing");
    run(character, 0.8);
    character.react("testFailed");
    run(character, 0.1);
    expect(character.snapshot.face).toBe("wince");
    run(character, 1.2);
    expect(character.snapshot.face).toBe("worried");
    run(character, 3);
    expect(character.snapshot.face).not.toBe("worried");

    character.react("testPassed");
    run(character, 0.1);
    expect(character.snapshot.face).toBe("relieved");
  });

  it("turns back into the body to look at a user who replied", () => {
    const character = new Character({ look: LUMI, size: 96 });
    character.setState("reading");
    until(character, () => character.snapshot.morph >= 0.99);
    character.react("userReplied");
    run(character, 0.4);
    expect(character.snapshot.morph).toBeLessThan(0.05);
    expect(character.snapshot.face).toBe("attentive");
  });

  it("draws a glyph registered from outside the engine", () => {
    const character = new Character({ look: LUMI, size: 96 });
    character.setState("delegating");
    until(character, () => character.snapshot.morph >= 0.99);
    const before = draw(character);
    const plane = glyphFor("plane")!;
    try {
      registerGlyph({
        ...plane,
        outline: [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ],
      });
      character.step(1 / 30);
      expect(draw(character)).not.toBe(before);
    } finally {
      registerGlyph(plane);
    }
  });
});

describe("migrateLook", () => {
  it("keeps Lumi's look and maps the earlier renderer's ids", () => {
    expect(migrateLook({ shape: "blob", color: "blue" })).toEqual({ shape: "blob", color: "blue" });
    expect(migrateLook({ shape: "capsule", color: "magenta" })).toEqual({
      shape: "pillar",
      color: "pink",
    });
    expect(migrateLook({ shape: "no-such-shape", color: "no-such-color" })).toEqual({
      shape: "blob",
      color: "blue",
    });
  });
});
