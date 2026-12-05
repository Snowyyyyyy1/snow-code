import type { BotActivity } from "@t3tools/client-runtime/bot-activity";
import { type Bot, BotId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  DEFAULT_CLIENT_SETTINGS,
  MAX_THREAD_BOT_SIZE,
  MIN_THREAD_BOT_SIZE,
} from "@t3tools/contracts/settings";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

interface Drawn {
  readonly state: unknown;
  readonly size: number;
}

const state = vi.hoisted(() => ({
  activity: "idle" as BotActivity,
  mounts: [] as Array<{ host: HTMLElement } & Drawn>,
  updates: [] as Array<Drawn>,
}));

vi.mock("@t3tools/bot-character", () => ({
  characterRenderer: {
    shapes: [{ id: "owl", label: "Owl" }],
    colors: [{ id: "moss", label: "Moss", value: "rgb(0, 128, 0)" }],
    mount(host: HTMLElement, frame: Drawn) {
      state.mounts.push({ host, state: frame.state, size: frame.size });
      host.dataset.character = "drawn";
      return { update: (next: Drawn) => state.updates.push(next), destroy: () => {} };
    },
  },
}));

const scout: Bot = {
  id: BotId.make("00000000-0000-4000-8000-000000000001"),
  displayName: "Scout",
  avatar: { kind: "character", shape: "owl", color: "moss" },
  persona: "",
  rules: "",
  modelChain: [],
  primary: false,
  private: false,
  workStyle: "threads",
  mainThreadId: null,
  capabilities: {
    skills: "inherit",
    mcp: "inherit",
    tools: "inherit",
    skillAllow: [],
    mcpAllow: [],
    toolAllow: [],
  },
  toolPermissions: {},
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

vi.mock("../../state/bots", () => ({
  useThreadBot: () => scout,
  useThreadBotActivity: () => state.activity,
}));

import "~/index.css";
import { render } from "../../../test/render";
import { updateClientSettings } from "../../hooks/useSettings";
import { ThreadBotPerch, ThreadBotRowSeat } from "./ThreadBotSeats";

const threadRef = {
  environmentId: EnvironmentId.make("laptop"),
  threadId: ThreadId.make("thread-seats"),
};

const seated = (seat: HTMLElement) => seat.querySelector("[data-character]") !== null;
const box = (element: Element | null | undefined) => {
  const { width, height } = element!.getBoundingClientRect();
  return { width, height };
};

async function setup(size: number = DEFAULT_CLIENT_SETTINGS.threadBotSize) {
  state.mounts = [];
  state.updates = [];
  state.activity = "working";
  await updateClientSettings({ threadBotSize: size });
  onTestFinished(() =>
    updateClientSettings({ threadBotSize: DEFAULT_CLIENT_SETTINGS.threadBotSize }),
  );
}

function Seats(props: { readonly row: "shown" | "scrolled away" | "gone" }) {
  return (
    <>
      {props.row === "gone" ? null : (
        <div
          data-testid="row"
          style={{ position: "fixed", top: props.row === "shown" ? 0 : -1000, display: "flex" }}
        >
          <ThreadBotRowSeat threadRef={threadRef} bot={scout} />
        </div>
      )}
      <div data-testid="perch" style={{ marginTop: 120 }}>
        <ThreadBotPerch threadRef={threadRef} />
      </div>
    </>
  );
}

describe("bot seats", () => {
  it("puts the bot in the working row while that row is on screen, and only there", async () => {
    state.mounts = [];
    state.activity = "working";
    await using screen = await render(<Seats row="shown" />);
    const row = screen.getByTestId("row").element() as HTMLElement;
    const perch = screen.getByTestId("perch").element() as HTMLElement;
    await expect.poll(() => seated(row)).toBe(true);
    expect(seated(perch)).toBe(false);
  });

  it("hops the bot down to the composer when its working row scrolls away", async () => {
    state.mounts = [];
    state.activity = "working";
    await using screen = await render(<Seats row="shown" />);
    const row = screen.getByTestId("row").element() as HTMLElement;
    const perch = screen.getByTestId("perch").element() as HTMLElement;
    await expect.poll(() => seated(row)).toBe(true);

    await screen.rerender(<Seats row="scrolled away" />);
    await expect.poll(() => seated(perch)).toBe(true);
    expect(seated(row)).toBe(false);
  });

  it("flies home from the window's edge when a jump leaves the row far off screen", async () => {
    await setup();
    await using screen = await render(<Seats row="shown" />);
    await expect.poll(() => seated(screen.getByTestId("row").element() as HTMLElement)).toBe(true);

    const perch = screen.getByTestId("perch").element() as HTMLElement;
    const starts: Array<DOMRect> = [];
    const watch = new MutationObserver(() => {
      const flier = perch.querySelector<HTMLElement>("span.block");
      if (starts.length === 0 && flier?.style.transform) starts.push(flier.getBoundingClientRect());
    });
    watch.observe(perch, { subtree: true, childList: true, attributeFilter: ["style"] });
    onTestFinished(() => watch.disconnect());

    await screen.rerender(<Seats row="scrolled away" />);
    await expect.poll(() => starts.length).toBe(1);
    // The row went 1000px above the window, but the bot sets off just above its top edge.
    const [start] = starts;
    expect(start!.top).toBeGreaterThanOrEqual(-start!.height - 1);
    expect(start!.top).toBeLessThan(0);
  });

  it("flies the bot back onto the composer when the turn ends, finishing as it lands", async () => {
    state.mounts = [];
    state.activity = "working";
    await using screen = await render(<Seats row="shown" />);
    await expect.poll(() => seated(screen.getByTestId("row").element() as HTMLElement)).toBe(true);

    state.activity = "idle";
    await screen.rerender(<Seats row="gone" />);
    const perch = screen.getByTestId("perch").element() as HTMLElement;
    expect(seated(perch)).toBe(true);
    // It sets off from the row, which sat above the composer.
    expect(perch.querySelector<HTMLElement>("span.block")!.style.transform).toMatch(
      /^translate\(-?[\d.]+px, -[\d.]+px\)$/,
    );
    const landed = state.mounts.at(-1)!;
    expect(perch.contains(landed.host)).toBe(true);
    expect(landed.state).toBe("finished");
  });

  it("stands the bot at the size this device chose, still moving at the smallest", async () => {
    for (const size of [MIN_THREAD_BOT_SIZE, MAX_THREAD_BOT_SIZE]) {
      await setup(size);
      await using screen = await render(<Seats row="shown" />);
      const row = screen.getByTestId("row").element() as HTMLElement;
      await expect.poll(() => seated(row)).toBe(true);
      expect(box(row.firstElementChild)).toEqual({ width: size, height: size });
      expect(state.mounts.at(-1)).toMatchObject({ state: "working", size });
      const perch = screen.getByTestId("perch").element() as HTMLElement;
      // The perch is as tall as the character's feet are low, so a bigger bot overhangs more.
      expect(box(perch.firstElementChild).height).toBe(Math.round((size * 46) / 56));
    }
  });

  it("resizes a seated bot in place instead of drawing it again", async () => {
    await setup();
    await using screen = await render(<Seats row="shown" />);
    const row = screen.getByTestId("row").element() as HTMLElement;
    await expect.poll(() => seated(row)).toBe(true);
    const mounted = state.mounts.length;

    await updateClientSettings({ threadBotSize: MAX_THREAD_BOT_SIZE });
    await expect
      .poll(() => box(row.firstElementChild))
      .toEqual({ width: MAX_THREAD_BOT_SIZE, height: MAX_THREAD_BOT_SIZE });
    expect(state.mounts).toHaveLength(mounted);
    expect(state.updates.at(-1)).toMatchObject({ size: MAX_THREAD_BOT_SIZE });
  });

  it("still lands in the row when the size changes mid-flight", async () => {
    await setup(MIN_THREAD_BOT_SIZE);
    await using screen = await render(<Seats row="shown" />);
    const row = screen.getByTestId("row").element() as HTMLElement;
    const perch = screen.getByTestId("perch").element() as HTMLElement;
    expect(perch.querySelector<HTMLElement>("span.block")!.style.transform).not.toBe("");

    await updateClientSettings({ threadBotSize: MAX_THREAD_BOT_SIZE });
    await expect.poll(() => seated(row)).toBe(true);
    expect(seated(perch)).toBe(false);
    expect(state.mounts.at(-1)).toMatchObject({ size: MAX_THREAD_BOT_SIZE });
  });
});
