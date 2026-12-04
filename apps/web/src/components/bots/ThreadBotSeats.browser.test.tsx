import type { BotActivity } from "@t3tools/client-runtime/bot-activity";
import { type Bot, BotId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  activity: "idle" as BotActivity,
  mounts: [] as Array<{ host: HTMLElement; state: unknown }>,
}));

vi.mock("@t3tools/bot-character", () => ({
  characterRenderer: {
    shapes: [{ id: "owl", label: "Owl" }],
    colors: [{ id: "moss", label: "Moss", value: "rgb(0, 128, 0)" }],
    mount(host: HTMLElement, frame: { state: unknown }) {
      state.mounts.push({ host, state: frame.state });
      host.dataset.character = "drawn";
      return { update: () => {}, destroy: () => {} };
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
import { ThreadBotPerch, ThreadBotRowSeat } from "./ThreadBotSeats";

const threadRef = {
  environmentId: EnvironmentId.make("laptop"),
  threadId: ThreadId.make("thread-seats"),
};

const seated = (seat: HTMLElement) => seat.querySelector("[data-character]") !== null;

function Seats(props: { readonly row: "shown" | "scrolled away" | "gone" }) {
  return (
    <>
      {props.row === "gone" ? null : (
        <div
          data-testid="row"
          style={{ position: "fixed", top: props.row === "shown" ? 0 : -1000 }}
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
});
