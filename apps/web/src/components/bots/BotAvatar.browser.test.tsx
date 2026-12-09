import { BOT_ACTIVITY_BEAT_MS } from "@t3tools/client-runtime/bot-activity";
import { BotId, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

// The renderer module loads once per file, so one fake stands in for it and records into `state`.
const state = vi.hoisted(() => ({
  calls: [] as Array<[string, unknown]>,
  pictureUrl: null as string | null,
}));

vi.mock("@t3tools/bot-character", () => ({
  characterRenderer: {
    shapes: [{ id: "blob", label: "Owl" }],
    colors: [{ id: "blue", label: "Moss", value: "rgb(0, 128, 0)" }],
    mount(host: HTMLElement, frame: unknown) {
      state.calls.push(["mount", frame]);
      host.dataset.character = "drawn";
      return {
        update: (next: unknown) => state.calls.push(["update", next]),
        destroy: () => state.calls.push(["destroy", null]),
      };
    },
  },
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (() =>
    state.pictureUrl === null
      ? { _tag: "Loading" }
      : { _tag: "Success", url: state.pictureUrl, expiresAt: 0 }) as never,
}));

import "~/index.css";
import { fakeTimers, render } from "../../../test/render";
import { BotAvatar } from "./BotAvatar";

const source = {
  environmentId: EnvironmentId.make("laptop"),
  botId: BotId.make("00000000-0000-4000-8000-000000000001"),
};
const owl = { kind: "character", shape: "blob", color: "blue" } as const;
const PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function setup() {
  state.calls = [];
  state.pictureUrl = null;
}

describe("BotAvatar", () => {
  it("shows an emoji on its color", async () => {
    setup();
    await using screen = await render(
      <BotAvatar avatar={{ kind: "emoji", emoji: "🦉", color: "#6366f1" }} displayName="Scout" />,
    );
    await expect.element(screen.getByText("🦉")).toHaveStyle({ backgroundColor: "#6366f1" });
  });

  it("shows the letter on the look's color for a shape the renderer does not draw", async () => {
    setup();
    await using screen = await render(
      <BotAvatar avatar={{ ...owl, shape: "pillar" }} displayName="scout" size="md" />,
    );
    await expect.element(screen.getByText("S")).toHaveStyle({ backgroundColor: "rgb(0, 128, 0)" });
    expect(state.calls).toEqual([]);
  });

  it("mounts a character once, hands it each new state, and destroys it on unmount", async () => {
    setup();
    await using screen = await render(<BotAvatar avatar={owl} displayName="Scout" size="md" />);
    await vi.waitFor(() =>
      expect(state.calls).toEqual([
        ["mount", { look: { shape: "blob", color: "blue" }, state: "idle", size: 32 }],
      ]),
    );
    await screen.rerender(
      <BotAvatar avatar={owl} displayName="Scout" size="md" activity="working" />,
    );
    await vi.waitFor(() =>
      expect(state.calls.at(-1)).toEqual([
        "update",
        { look: { shape: "blob", color: "blue" }, state: "arrived", size: 32 },
      ]),
    );
    expect(screen.container.querySelector('[role="img"]')).toBeNull();
    await screen.unmount();
    expect(state.calls.filter(([call]) => call === "mount")).toHaveLength(1);
    expect(state.calls.at(-1)).toEqual(["destroy", null]);
  });

  it("rests a small character and marks it, since its motion is too small to read", async () => {
    setup();
    await using screen = await render(<BotAvatar avatar={owl} displayName="Scout" size="xs" />);
    await screen.rerender(
      <BotAvatar avatar={owl} displayName="Scout" size="xs" activity="working" />,
    );
    await expect.element(screen.getByRole("img", { name: "Working" })).toBeVisible();
    expect(state.calls).toEqual([
      ["mount", { look: { shape: "blob", color: "blue" }, state: "idle", size: 16 }],
    ]);
  });

  it("keeps a character moving at a pixel size, as small as a seat goes", async () => {
    setup();
    await using screen = await render(
      <BotAvatar avatar={owl} displayName="Scout" size={32} activity="working" />,
    );
    await expect.element(screen.getByRole("img", { name: "Working" })).not.toBeInTheDocument();
    expect(state.calls).toEqual([
      ["mount", { look: { shape: "blob", color: "blue" }, state: "working", size: 32 }],
    ]);
  });

  it("scales an emoji and its mark with a pixel size", async () => {
    setup();
    const emoji = { kind: "emoji", emoji: "🦉", color: "#6366f1" } as const;
    for (const [size, face, mark] of [
      [32, 14, 8],
      [80, 34, 20],
    ] as const) {
      await using screen = await render(
        <BotAvatar avatar={emoji} displayName="Scout" size={size} activity="working" />,
      );
      const frame = screen.getByText("🦉").element().parentElement!;
      expect(frame.getBoundingClientRect().width).toBe(size);
      expect(getComputedStyle(frame).fontSize).toBe(`${face}px`);
      const badge = screen.getByRole("img", { name: "Working" }).element();
      expect(badge.getBoundingClientRect().width).toBe(mark);
    }
  });

  it("shows a picture, and the letter when it fails to load", async () => {
    setup();
    state.pictureUrl = PIXEL_PNG;
    const picture = { kind: "image", assetId: "stored.png" } as const;
    await using screen = await render(
      <BotAvatar avatar={picture} displayName="Scout" source={source} />,
    );
    await expect.element(screen.getByText("S")).not.toBeInTheDocument();
    expect(screen.container.querySelector("img")?.getAttribute("src")).toBe(PIXEL_PNG);

    state.pictureUrl = "data:image/png;base64,broken";
    await screen.rerender(
      <BotAvatar
        avatar={{ ...picture, assetId: "next.png" }}
        displayName="Scout"
        source={source}
      />,
    );
    await expect.element(screen.getByText("S")).toBeVisible();
  });

  it("marks what the bot is doing", async () => {
    setup();
    const emoji = { kind: "emoji", emoji: "🦉", color: "#6366f1" } as const;
    await using screen = await render(<BotAvatar avatar={emoji} displayName="Scout" />);
    for (const [activity, label] of [
      ["thinking", "Thinking"],
      ["recalling", "Recalling"],
      ["browsing", "Browsing"],
      ["editing", "Editing"],
      ["testing", "Testing"],
      ["delegating", "Delegating"],
      ["needsApproval", "Needs approval"],
      ["needsAnswer", "Needs an answer"],
      ["failed", "Failed"],
    ] as const) {
      await screen.rerender(<BotAvatar avatar={emoji} displayName="Scout" activity={activity} />);
      await expect.element(screen.getByRole("img", { name: label })).toBeVisible();
    }
  });

  it("shows a finished check for one beat after work ends", async () => {
    setup();
    const emoji = { kind: "emoji", emoji: "🦉", color: "#6366f1" } as const;
    await using screen = await render(
      <BotAvatar avatar={emoji} displayName="Scout" activity="working" />,
    );
    using _timers = fakeTimers();
    await screen.rerender(<BotAvatar avatar={emoji} displayName="Scout" activity="idle" />);
    const finished = () => screen.container.querySelector('[aria-label="Finished"]');
    expect(finished()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(BOT_ACTIVITY_BEAT_MS - 1);
    expect(finished()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(finished()).toBeNull());
  });
});
