import {
  BOT_ACTIVITY_BEAT_MS,
  botActivityBeat,
  type BotActivity,
  type BotActivityBeat,
  type BotAvatarState,
} from "@t3tools/client-runtime/bot-activity";
import { useEffect, useState } from "react";

/** A character this small cannot show its state, so it rests and wears a mark like every other avatar. */
export const BOT_CHARACTER_MARK_MAX_SIZE = 28;

/** The static mark an avatar wears for its state: where it sits and what it means. */
export type BotAvatarMark = "busy" | "attention" | "failed" | "finished";

export function botAvatarMark(state: BotAvatarState): BotAvatarMark | null {
  switch (state) {
    case "idle":
      return null;
    case "needsApproval":
    case "needsAnswer":
      return "attention";
    case "failed":
      return "failed";
    case "finished":
      return "finished";
    case "arrived":
    case "thinking":
    case "working":
    case "browsing":
    case "searching":
    case "reading":
    case "viewing":
    case "editing":
    case "testing":
    case "building":
    case "committing":
    case "operating":
    case "delegating":
    case "recalling":
    case "remembering":
    case "consulting":
    case "handingOff":
      return "busy";
  }
}

/**
 * The activity, or the beat it just started or finished with until the beat ends. `from` is what
 * the bot last showed in another seat, so a move between seats still plays the beat.
 */
export function useBotAvatarState(activity: BotActivity, from?: BotActivity): BotAvatarState {
  const [previous, setPrevious] = useState(from ?? activity);
  // A new object per change, so a beat that repeats restarts its timer.
  const [beat, setBeat] = useState<{ readonly beat: BotActivityBeat } | null>(null);
  if (previous !== activity) {
    setPrevious(activity);
    const next = botActivityBeat(previous, activity);
    setBeat(next === null ? null : { beat: next });
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer ends the beat it started
  useEffect(() => {
    if (beat === null) return;
    const timer = setTimeout(() => setBeat(null), BOT_ACTIVITY_BEAT_MS);
    return () => clearTimeout(timer);
  }, [beat]);
  return beat?.beat ?? activity;
}
