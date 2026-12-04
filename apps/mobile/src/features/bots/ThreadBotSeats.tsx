import { useAtom } from "@effect/atom-react";
import { useViewabilityAmount } from "@legendapp/list/react-native";
import type { BotActivity } from "@t3tools/client-runtime/bot-activity";
import {
  BOT_FEET_AT,
  BOT_FLIGHT_ARC,
  BOT_FLIGHT_MS,
  type BotSeat,
  botSeatLanded,
  botSeatOnComposer,
  botSeatRowGone,
  botSeatRowShown,
} from "@t3tools/client-runtime/bot-seat";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { Bot, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useCallback, useEffectEvent, useLayoutEffect, useState } from "react";
import { useWindowDimensions, View, type ViewInstance } from "react-native";
import Reanimated, {
  type AnimatedRef,
  cancelAnimation,
  Easing,
  measure,
  useAnimatedRef,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { useEnvironmentBots, useThreadBotStatus } from "../../state/bots";
import { BotAvatar } from "./BotAvatar";
import { useThreadBotSize } from "./threadBotSize";

/** Where the bot was when it left the working row, in window points. */
interface Departure {
  readonly x: number;
  readonly y: number;
  readonly activity: BotActivity;
}

type Slot = AnimatedRef<ViewInstance>;

const botSeatAtom = Atom.family((key: string) =>
  Atom.make<BotSeat<Slot, Departure>>(botSeatOnComposer).pipe(
    Atom.withLabel(`mobile:bot-seat:${key}`),
  ),
);

function useSeatedBot(threadRef: ScopedThreadRef) {
  const status = useThreadBotStatus(threadRef);
  const bots = useEnvironmentBots(status === null ? null : threadRef.environmentId);
  const bot =
    status === null ? undefined : bots?.find((candidate) => candidate.id === status.botId);
  return status === null || bot === undefined ? null : { bot, activity: status.activity };
}

/** The bot's seat on the composer's top edge: where it waits between turns, and while its working row is off screen. */
export function ThreadBotPerch({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const seated = useSeatedBot(threadRef);
  if (seated === null) return null;
  return <Perch threadRef={threadRef} bot={seated.bot} activity={seated.activity} />;
}

function Perch({
  threadRef,
  bot,
  activity,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly bot: Bot;
  readonly activity: BotActivity;
}) {
  const [seat, setSeat] = useAtom(botSeatAtom(threadKey(threadRef)));
  const size = useThreadBotSize();
  const home = useAnimatedRef<ViewInstance>();
  const progress = useSharedValue(1);
  const reducedMotion = useReducedMotion();
  const flyTo = seat.at === "flying" ? seat.row : null;
  const arrival = seat.at === "composer" ? seat.from : null;
  const landed = useEffectEvent((row: Slot) => setSeat((current) => botSeatLanded(current, row)));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the flight between the composer and the working row on the UI thread
  useLayoutEffect(() => {
    if (flyTo === null && arrival === null) return;
    const land = () => {
      if (flyTo !== null) landed(flyTo);
    };
    if (reducedMotion) {
      land();
      return;
    }
    progress.set(0);
    progress.set(
      withTiming(1, { duration: BOT_FLIGHT_MS, easing: Easing.linear }, (finished) => {
        "worklet";
        if (finished) scheduleOnRN(land);
      }),
    );
    return () => cancelAnimation(progress);
  }, [flyTo, arrival, reducedMotion, progress]);
  // Both ends are read every frame, so the bot meets a row the feed is still scrolling.
  const flight = useAnimatedStyle(() => {
    if (flyTo === null && arrival === null) {
      return { opacity: 1, transform: [{ translateX: 0 }, { translateY: 0 }] };
    }
    const base = measure(home);
    const end = flyTo === null ? base : measure(flyTo);
    // Nothing is measured on the JS thread, so a new flight stays hidden until its first frame.
    if (base === null || end === null) {
      return { opacity: 0, transform: [{ translateX: 0 }, { translateY: 0 }] };
    }
    const startX = arrival === null ? base.pageX : arrival.x;
    const startY = arrival === null ? base.pageY : arrival.y;
    const t = progress.get();
    const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    return {
      opacity: 1,
      transform: [
        { translateX: startX + (end.pageX - startX) * eased - base.pageX },
        {
          translateY:
            startY +
            (end.pageY - startY) * eased -
            base.pageY -
            BOT_FLIGHT_ARC * Math.sin(Math.PI * t),
        },
      ],
    };
  }, [flyTo, arrival]);
  // Its box overhangs the composer by the margin under its body, so the body stands on the edge.
  return (
    <View pointerEvents="none" style={{ height: Math.round(size * BOT_FEET_AT) }}>
      <Reanimated.View
        ref={home}
        collapsable={false}
        style={{ position: "absolute", top: 0, left: 12, width: size, height: size }}
      />
      {seat.at === "row" ? null : (
        <Reanimated.View style={[{ position: "absolute", top: 0, left: 12 }, flight]}>
          <BotAvatar
            avatar={bot.avatar}
            displayName={bot.displayName}
            environmentId={threadRef.environmentId}
            botId={bot.id}
            activity={activity}
            from={arrival?.activity}
            size={size}
          />
        </Reanimated.View>
      )}
    </View>
  );
}

/** The working row's seat. The bot flies into it while the row is on screen. */
export function ThreadBotRowSeat({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const seated = useSeatedBot(threadRef);
  if (seated === null) return null;
  return <RowSeat threadRef={threadRef} bot={seated.bot} activity={seated.activity} />;
}

function RowSeat({
  threadRef,
  bot,
  activity,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly bot: Bot;
  readonly activity: BotActivity;
}) {
  const [seat, setSeat] = useAtom(botSeatAtom(threadKey(threadRef)));
  const size = useThreadBotSize();
  const slot = useAnimatedRef<ViewInstance>();
  const { height: windowHeight } = useWindowDimensions();
  const [visible, setVisible] = useState(false);
  useViewabilityAmount(useCallback((token) => setVisible(token.sizeVisible > 0), []));
  const giveBack = useEffectEvent(() => {
    const rect = slot.current?.getBoundingClientRect();
    // A row already taken off screen has no place left, so the bot just appears on the composer.
    const from =
      rect === undefined || rect.width === 0
        ? null
        : {
            x: rect.x,
            // A jump to the end leaves the row far off screen, so the bot sets off from the window's edge.
            y: Math.min(Math.max(rect.y, -rect.height), windowHeight),
            activity,
          };
    setSeat((current) => botSeatRowGone(current, slot, from));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- claims the bot while the row is on screen, and gives it back when the row goes
  useLayoutEffect(() => {
    if (!visible) return;
    setSeat((current) => botSeatRowShown(current, slot));
    return () => giveBack();
  }, [visible, slot, setSeat]);
  return (
    <Reanimated.View ref={slot} collapsable={false} style={{ width: size, height: size }}>
      {seat.at === "row" && seat.row === slot ? (
        <BotAvatar
          avatar={bot.avatar}
          displayName={bot.displayName}
          environmentId={threadRef.environmentId}
          botId={bot.id}
          activity={activity}
          size={size}
        />
      ) : null}
    </Reanimated.View>
  );
}
