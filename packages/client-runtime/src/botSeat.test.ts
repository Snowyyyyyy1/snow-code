import { describe, expect, it } from "vite-plus/test";

import {
  type BotSeat,
  botSeatLanded,
  botSeatOnComposer,
  botSeatRowGone,
  botSeatRowShown,
} from "./botSeat.ts";

type Seat = BotSeat<string, { readonly top: number }>;
const home: Seat = botSeatOnComposer;

describe("bot seat", () => {
  it("flies to a row that shows, and the row takes it once it lands", () => {
    const flying = botSeatRowShown(home, "row-1");
    expect(flying).toEqual({ at: "flying", row: "row-1" });
    expect(botSeatLanded(flying, "row-1")).toEqual({ at: "row", row: "row-1" });
  });

  it("keeps its seat when the row it holds shows again", () => {
    const seated: Seat = { at: "row", row: "row-1" };
    expect(botSeatRowShown(seated, "row-1")).toBe(seated);
  });

  it("goes home from where it left the row it held", () => {
    const seated: Seat = { at: "row", row: "row-1" };
    expect(botSeatRowGone(seated, "row-1", { top: 40 })).toEqual({
      at: "composer",
      from: { top: 40 },
    });
    const flying: Seat = { at: "flying", row: "row-1" };
    expect(botSeatRowGone(flying, "row-1", { top: 40 })).toEqual({
      at: "composer",
      from: { top: 40 },
    });
  });

  it("ignores rows it does not hold", () => {
    const seated: Seat = { at: "row", row: "row-2" };
    expect(botSeatRowGone(seated, "row-1", { top: 40 })).toBe(seated);
    expect(botSeatRowGone(home, "row-1", { top: 40 })).toBe(home);
    expect(botSeatLanded(seated, "row-1")).toBe(seated);
    expect(botSeatLanded(home, "row-1")).toBe(home);
  });

  it("flies to a newer row instead of the one it holds", () => {
    expect(botSeatRowShown({ at: "row", row: "row-1" }, "row-2")).toEqual({
      at: "flying",
      row: "row-2",
    });
  });
});
