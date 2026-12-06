import { BOT_ACTIVITY_BEAT_MS, type BotActivity } from "@t3tools/client-runtime/bot-activity";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { botAvatarMark, useBotAvatarState } from "./botAvatarState";

describe("botAvatarMark", () => {
  it.each([
    ["idle", null],
    ["thinking", "busy"],
    ["working", "busy"],
    ["recalling", "busy"],
    ["remembering", "busy"],
    ["consulting", "busy"],
    ["handingOff", "busy"],
    ["browsing", "busy"],
    ["searching", "busy"],
    ["reading", "busy"],
    ["viewing", "busy"],
    ["editing", "busy"],
    ["testing", "busy"],
    ["building", "busy"],
    ["committing", "busy"],
    ["operating", "busy"],
    ["delegating", "busy"],
    ["arrived", "busy"],
    ["needsApproval", "attention"],
    ["needsAnswer", "attention"],
    ["failed", "failed"],
    ["finished", "finished"],
  ] as const)("marks %s as %s", (state, mark) => {
    expect(botAvatarMark(state)).toBe(mark);
  });
});

describe("useBotAvatarState", () => {
  async function mount(initial: BotActivity, from?: BotActivity) {
    const seen: string[] = [];
    function Probe(props: { readonly activity: BotActivity }) {
      const state = useBotAvatarState(props.activity, from);
      useLayoutEffect(() => {
        seen.push(state);
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe activity={initial} />));
    return {
      seen,
      set: (activity: BotActivity) => act(async () => root.render(<Probe activity={activity} />)),
      [Symbol.dispose]: () => act(() => root.unmount()),
    };
  }

  it("plays an arrival beat, then shows the activity", async () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers();
    using probe = await mount("idle");
    await probe.set("working");
    expect(probe.seen.at(-1)).toBe("arrived");
    await act(async () => vi.advanceTimersByTime(BOT_ACTIVITY_BEAT_MS - 1));
    expect(probe.seen.at(-1)).toBe("arrived");
    await act(async () => vi.advanceTimersByTime(1));
    expect(probe.seen.at(-1)).toBe("working");
  });

  it("plays a finish beat when work ends, then rests", async () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers();
    using probe = await mount("thinking");
    expect(probe.seen.at(-1)).toBe("thinking");
    await probe.set("idle");
    expect(probe.seen.at(-1)).toBe("finished");
    await act(async () => vi.advanceTimersByTime(BOT_ACTIVITY_BEAT_MS));
    expect(probe.seen.at(-1)).toBe("idle");
  });

  it("shows a change with no beat at once, cutting a running beat short", async () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers();
    using probe = await mount("idle");
    await probe.set("thinking");
    expect(probe.seen.at(-1)).toBe("arrived");
    await probe.set("needsApproval");
    expect(probe.seen.at(-1)).toBe("needsApproval");
    await probe.set("failed");
    expect(probe.seen.at(-1)).toBe("failed");
  });

  it("plays the finish beat when it moves seats as its work ends", async () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers();
    using probe = await mount("idle", "working");
    expect(probe.seen.at(-1)).toBe("finished");
    await act(async () => vi.advanceTimersByTime(BOT_ACTIVITY_BEAT_MS));
    expect(probe.seen.at(-1)).toBe("idle");
  });

  it("gives a beat that plays again its full length", async () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers();
    using probe = await mount("idle");
    await probe.set("working");
    await act(async () => vi.advanceTimersByTime(BOT_ACTIVITY_BEAT_MS - 100));
    await probe.set("failed");
    await probe.set("working");
    await act(async () => vi.advanceTimersByTime(200));
    expect(probe.seen.at(-1)).toBe("arrived");
  });
});
