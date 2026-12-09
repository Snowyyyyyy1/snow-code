import { describe, expect, it } from "vite-plus/test";

import { Character } from "./character.ts";

const LUMI = { shape: "blob", color: "blue" } as const;
const TIMINGS = { restless: 4, drowsy: 8, doze: 12, awayDrowsy: 2, awayDoze: 5 };

/** A 56px character at (100, 100) on a page; targets are page coordinates. */
const make = (state: "idle" | "working" = "idle") => {
  const character = new Character({ look: LUMI, size: 56, seed: "attention", timings: TIMINGS });
  character.setOrigin(100, 100, 56);
  character.setState(state);
  return character;
};

const run = (character: Character, seconds: number) => {
  for (let t = 0; t < seconds; t += 1 / 30) character.step(1 / 30);
};

// Where it looks, left (-1) to right (1).
const gazeX = (character: Character) => character.snapshot.gaze[0];

describe("attention", () => {
  it("looks at what was reported, right or left", () => {
    const character = make();
    character.attend({ kind: "notice", point: [600, 100] });
    run(character, 0.3);
    expect(gazeX(character)).toBeGreaterThan(0.05);
    const other = make();
    other.attend({ kind: "notice", point: [-400, 100] });
    run(other, 0.3);
    expect(gazeX(other)).toBeLessThan(-0.05);
  });

  it("picks the higher priority when two things happen together", () => {
    const character = make();
    character.attend({ id: "pointer", kind: "pointer", point: [-400, 100] });
    character.attend({
      id: "prompt",
      kind: "prompt",
      rect: { x: 600, y: 90, width: 80, height: 20 },
    });
    run(character, 0.4);
    expect(gazeX(character)).toBeGreaterThan(0.05);
  });

  it("holds a target for a moment instead of flitting to a slightly newer one", () => {
    const character = make();
    character.attend({ id: "a", kind: "scroll", point: [600, 100] });
    run(character, 0.1);
    character.attend({ id: "b", kind: "scroll", point: [-400, 100] });
    run(character, 0.15);
    expect(gazeX(character)).toBeGreaterThan(0);
  });

  it("gets bored of a still target and looks away", () => {
    const character = make();
    character.attend({ id: "card", kind: "selection", point: [600, 100], ttl: 60 });
    run(character, 0.5);
    const engaged = gazeX(character);
    run(character, 6);
    expect(gazeX(character)).toBeLessThan(engaged);
  });

  it("lets only important things pull a busy character away from its work", () => {
    const character = make("working");
    run(character, 1);
    const working = gazeX(character);
    character.attend({ id: "pointer", kind: "pointer", point: [900, 100] });
    run(character, 0.3);
    expect(Math.abs(gazeX(character) - working)).toBeLessThan(0.05);
    character.attend({ id: "prompt", kind: "prompt", point: [900, 100] });
    run(character, 0.3);
    expect(gazeX(character)).toBeGreaterThan(working + 0.05);
  });

  it("waits expectantly when the user stops typing", () => {
    const character = make();
    for (let key = 0; key < 6; key += 1) {
      character.attend({
        id: "composer",
        kind: "typing",
        rect: { x: 60, y: 300, width: 300, height: 40 },
      });
      run(character, 0.2);
    }
    run(character, 1.6);
    expect(character.snapshot.face).toBe("hopeful");
  });

  it("dozes when nobody is around and wakes with a start when someone returns", () => {
    const character = make();
    character.elapse(13);
    run(character, 0.5);
    expect(character.snapshot.mood).toBe("dozing");
    character.attend({ kind: "pointer", point: [300, 100] });
    run(character, 0.1);
    expect(character.snapshot.face).toBe("surprised");
  });

  it("needs stepping as soon as something is reported to a resting character", () => {
    const character = make();
    run(character, 3);
    expect(character.animating).toBe(false);
    character.attend({ kind: "send", point: [100, 400], to: [500, 300] });
    expect(character.animating).toBe(true);
  });

  it("tells a resting host when the user's absence will change its mood", () => {
    const character = make();
    run(character, 5);
    character.presence(false);
    expect(character.nextMoodChange).toBeCloseTo(TIMINGS.awayDrowsy, 1);
  });

  it("gets drowsy soon after the window loses focus", () => {
    const character = make();
    character.presence(false);
    character.elapse(2.5);
    run(character, 0.5);
    expect(character.snapshot.mood).toBe("drowsy");
  });

  it("only shifts its eyes a little with reduced motion", () => {
    const full = make();
    const reduced = new Character({ look: LUMI, size: 56, reducedMotion: true });
    reduced.setOrigin(100, 100, 56);
    for (const character of [full, reduced]) {
      character.attend({ kind: "notice", point: [900, 100] });
      run(character, 0.5);
    }
    expect(gazeX(reduced)).toBeGreaterThan(0);
    expect(gazeX(reduced)).toBeLessThan(gazeX(full) * 0.6);
  });
});
