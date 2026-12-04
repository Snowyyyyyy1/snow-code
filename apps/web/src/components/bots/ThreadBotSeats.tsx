import { useAtom } from "@effect/atom-react";
import type { BotActivity } from "@t3tools/client-runtime/bot-activity";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { Bot, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { type Ref, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useThreadBot, useThreadBotActivity } from "../../state/bots";
import { BotAvatar } from "./BotAvatar";

/** Where the bot was when it left the working row, so the composer can fly it home from there. */
interface Departure {
  readonly rect: DOMRect;
  readonly activity: BotActivity;
}

/**
 * Where a thread's bot is. It waits on the composer; while the working row is on screen it flies
 * there, and the row takes it once it lands.
 */
type BotSeat =
  | { readonly at: "composer"; readonly from: Departure | null }
  | { readonly at: "flying" | "row"; readonly row: HTMLElement };

const onComposer: BotSeat = { at: "composer", from: null };
const holds = (seat: BotSeat, row: HTMLElement) => seat.at !== "composer" && seat.row === row;
const rowShown = (seat: BotSeat, row: HTMLElement): BotSeat =>
  holds(seat, row) ? seat : { at: "flying", row };
const rowGone = (seat: BotSeat, row: HTMLElement, from: Departure): BotSeat =>
  holds(seat, row) ? { at: "composer", from } : seat;
const landedIn = (seat: BotSeat, row: HTMLElement): BotSeat =>
  seat.at === "flying" && seat.row === row ? { at: "row", row } : seat;

const botSeatAtom = Atom.family((key: string) =>
  Atom.make<BotSeat>(onComposer).pipe(Atom.withLabel(`bot-seat:${key}`)),
);

// Flights are drawn on the composer's layer, above the timeline, and read both ends every frame
// so they meet a row the timeline is still scrolling.
const FLIGHT_MS = 480;
const ARC_PX = 36;
const flights = new WeakMap<HTMLElement, () => void>();

// A moving character's feet sit this far down its box: 46px on a 56px box.
const FEET_AT = 46 / 56;

const useSeatSize = () => useClientSettings((settings) => settings.threadBotSize);

const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** Flies `element` from `from` to `to`, where null is its own place. The cancel sends it home. */
function fly(
  element: HTMLElement,
  from: (() => DOMRect) | null,
  to: (() => DOMRect) | null,
  onLanded: () => void,
): () => void {
  flights.get(element)?.();
  const view = element.ownerDocument.defaultView;
  if (view === null || view.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    onLanded();
    return () => {};
  }
  const home = element.getBoundingClientRect();
  const start = performance.now();
  let frame = 0;
  const step = (now: number) => {
    const t = Math.min(1, (now - start) / FLIGHT_MS);
    const a = from?.() ?? home;
    const b = to?.() ?? home;
    const x = a.left + (b.left - a.left) * easeInOut(t) - home.left;
    const y = a.top + (b.top - a.top) * easeInOut(t) - home.top - ARC_PX * Math.sin(Math.PI * t);
    element.style.transform = `translate(${x}px, ${y}px)`;
    if (t < 1) frame = view.requestAnimationFrame(step);
    else onLanded();
  };
  step(start);
  const cancel = () => {
    view.cancelAnimationFrame(frame);
    element.style.transform = "";
    if (flights.get(element) === cancel) flights.delete(element);
  };
  flights.set(element, cancel);
  return cancel;
}

function SeatAvatar({
  threadRef,
  bot,
  activity,
  from,
  size,
  ref,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly bot: Bot;
  readonly activity: BotActivity;
  readonly from?: BotActivity | undefined;
  readonly size: number;
  readonly ref?: Ref<HTMLSpanElement>;
}) {
  return (
    <span ref={ref} className="block">
      <BotAvatar
        avatar={bot.avatar}
        displayName={bot.displayName}
        source={{ environmentId: threadRef.environmentId, botId: bot.id }}
        activity={activity}
        from={from}
        size={size}
      />
    </span>
  );
}

/** The bot's seat on the composer's top edge: where it waits between turns, and while its working row is off screen. */
export function ThreadBotPerch({ threadRef }: { readonly threadRef: ScopedThreadRef | null }) {
  const bot = useThreadBot(threadRef);
  if (bot === null || threadRef === null) return null;
  return <Perch threadRef={threadRef} bot={bot} />;
}

function Perch({ threadRef, bot }: { readonly threadRef: ScopedThreadRef; readonly bot: Bot }) {
  const [seat, setSeat] = useAtom(botSeatAtom(threadKey(threadRef)));
  const size = useSeatSize();
  // Its box overhangs the composer by the margin under its body, so the body stands on the edge.
  return (
    <div className="pointer-events-none relative" style={{ height: Math.round(size * FEET_AT) }}>
      {seat.at === "row" ? null : (
        <span className="absolute top-0 left-3">
          <PerchBot
            threadRef={threadRef}
            bot={bot}
            size={size}
            arrival={seat.at === "composer" ? seat.from : null}
            flyTo={seat.at === "flying" ? seat.row : null}
            onLanded={(row) => setSeat((current) => landedIn(current, row))}
          />
        </span>
      )}
    </div>
  );
}

function PerchBot({
  threadRef,
  bot,
  size,
  arrival,
  flyTo,
  onLanded,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly bot: Bot;
  readonly size: number;
  readonly arrival: Departure | null;
  readonly flyTo: HTMLElement | null;
  readonly onLanded: (row: HTMLElement) => void;
}) {
  const activity = useThreadBotActivity(threadRef);
  const element = useRef<HTMLSpanElement>(null);
  const landed = useEffectEvent((row: HTMLElement) => onLanded(row));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flies the bot home from the row it left
  useLayoutEffect(() => {
    if (element.current === null || arrival === null) return;
    return fly(
      element.current,
      () => arrival.rect,
      null,
      () => {},
    );
  }, [arrival]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flies the bot out to the working row, then hands it over
  useLayoutEffect(() => {
    if (element.current === null || flyTo === null) return;
    return fly(
      element.current,
      null,
      () => flyTo.getBoundingClientRect(),
      () => landed(flyTo),
    );
  }, [flyTo]);
  return (
    <SeatAvatar
      ref={element}
      threadRef={threadRef}
      bot={bot}
      activity={activity}
      from={arrival?.activity}
      size={size}
    />
  );
}

/** The working row's seat. The bot flies into it while the row is on screen. */
export function ThreadBotRowSeat({
  threadRef,
  bot,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly bot: Bot;
}) {
  const [seat, setSeat] = useAtom(botSeatAtom(threadKey(threadRef)));
  const activity = useThreadBotActivity(threadRef);
  const size = useSeatSize();
  const [slot, setSlot] = useState<HTMLSpanElement | null>(null);
  const departure = useEffectEvent((row: HTMLElement): Departure => {
    const { x, y, width, height } = row.getBoundingClientRect();
    // A jump to the end leaves the row far off screen, so the bot sets off from the window's edge.
    const top = Math.min(Math.max(y, -height), window.innerHeight);
    return { rect: new DOMRect(x, top, width, height), activity };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- claims the bot while the row is on screen, and gives it back when the row goes
  useLayoutEffect(() => {
    if (slot === null) return;
    const giveBack = () => {
      const from = departure(slot);
      setSeat((current) => rowGone(current, slot, from));
    };
    const observer = new IntersectionObserver((entries) => {
      if (entries.at(-1)?.isIntersecting) setSeat((current) => rowShown(current, slot));
      else giveBack();
    });
    observer.observe(slot);
    return () => {
      observer.disconnect();
      giveBack();
    };
  }, [slot, setSeat]);
  return (
    <span ref={setSlot} className="shrink-0" style={{ width: size, height: size }}>
      {seat.at === "row" && seat.row === slot ? (
        <SeatAvatar threadRef={threadRef} bot={bot} activity={activity} size={size} />
      ) : null}
    </span>
  );
}
