/**
 * Where a thread's bot is. It waits on the composer; while the working row is on screen it flies
 * there, and the row takes it once it lands. `Row` identifies a row's seat; `From` is where the
 * bot was when it left a row, so the composer can fly it home from there.
 */
export type BotSeat<Row, From> =
  | { readonly at: "composer"; readonly from: From | null }
  | { readonly at: "flying" | "row"; readonly row: Row };

export const botSeatOnComposer: BotSeat<never, never> = { at: "composer", from: null };

const holds = <Row, From>(seat: BotSeat<Row, From>, row: Row) =>
  seat.at !== "composer" && seat.row === row;

export const botSeatRowShown = <Row, From>(
  seat: BotSeat<Row, From>,
  row: Row,
): BotSeat<Row, From> => (holds(seat, row) ? seat : { at: "flying", row });

export const botSeatRowGone = <Row, From>(
  seat: BotSeat<Row, From>,
  row: Row,
  from: From | null,
): BotSeat<Row, From> => (holds(seat, row) ? { at: "composer", from } : seat);

export const botSeatLanded = <Row, From>(seat: BotSeat<Row, From>, row: Row): BotSeat<Row, From> =>
  seat.at === "flying" && seat.row === row ? { at: "row", row } : seat;

export const BOT_FLIGHT_MS = 480;
/** How far a flight rises above the straight line between its ends, at its middle. */
export const BOT_FLIGHT_ARC = 36;
/** A moving character's feet sit this far down its box: 46 on a 56 box. */
export const BOT_FEET_AT = 46 / 56;
