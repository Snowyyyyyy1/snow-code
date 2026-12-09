import { characterRenderer, type BotCharacterRenderer } from "@t3tools/bot-character";
import type { BotActivity, BotAvatarState } from "@t3tools/client-runtime/bot-activity";
import {
  migrateBotAvatar,
  type BotAvatar as BotAvatarValue,
  type BotId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Image } from "expo-image";
import { useGT } from "gt-react-native";
import { useEffect, useState, type ReactNode } from "react";
import { AppState, View } from "react-native";
import Reanimated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { SvgXml } from "react-native-svg";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useAssetUrlState } from "../../state/assets";
import {
  BOT_CHARACTER_MARK_MAX_SIZE,
  botAvatarMark,
  type BotAvatarMark,
  useBotAvatarState,
} from "./botAvatarState";

const CHARACTER_FRAME_MS = 1000 / 24;
// A resting character draws nothing until a blink or glance wakes it after a quiet moment this long.
const QUIET_MIN_MS = 3000;
const QUIET_SPAN_MS = 5000;
const POP_SCALE = 1.15;
const POP_MS = 140;

type BotAvatarProps = {
  readonly avatar: BotAvatarValue;
  readonly displayName: string;
  readonly size: number;
  readonly environmentId: EnvironmentId;
  /** Null while the bot is not created yet, so it has no stored picture. */
  readonly botId: BotId | null;
  /** A local picture shown in place of the stored one, such as an upload not saved yet. */
  readonly previewUri?: string | null;
  readonly activity?: BotActivity;
  /** What it last showed in another seat, so the move still plays the beat between the two. */
  readonly from?: BotActivity | undefined;
  /** Rests and fills its box, as in a list where many bots stand side by side. */
  readonly still?: boolean;
};

/** The bot's emoji, picture or character, showing what the bot is doing. */
export function BotAvatar({ activity = "idle", from, still = false, ...props }: BotAvatarProps) {
  const gt = useGT();
  const state = useBotAvatarState(activity, from);
  const label = botAvatarStateLabel(gt, state);
  const avatar = migrateBotAvatar(props.avatar);
  const character =
    avatar.kind === "character" &&
    characterRenderer?.shapes.some((shape) => shape.id === avatar.shape)
      ? characterRenderer
      : null;
  const rests = still || props.size < BOT_CHARACTER_MARK_MAX_SIZE;
  const marked = character === null || rests;
  return (
    <PopView size={props.size} pops={marked && state === "arrived"} accessibilityLabel={label}>
      {character !== null && avatar.kind === "character" ? (
        <CharacterFace
          renderer={character}
          shape={avatar.shape}
          color={avatar.color}
          state={rests ? "idle" : state}
          size={props.size}
          still={rests}
        />
      ) : (
        <StaticFace {...props} />
      )}
      {marked ? <StatusMark mark={botAvatarMark(state)} size={props.size} /> : null}
    </PopView>
  );
}

function PopView(props: {
  readonly size: number;
  readonly pops: boolean;
  readonly accessibilityLabel: string | null;
  readonly children: ReactNode;
}) {
  const reduceMotion = useReducedMotion();
  const scale = useSharedValue(1);
  const style = useAnimatedStyle(() => ({ transform: [{ scale: scale.get() }] }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the native pop once as an arrival beat starts
  useEffect(() => {
    if (!props.pops || reduceMotion) return;
    scale.set(
      withSequence(
        withTiming(POP_SCALE, { duration: POP_MS }),
        withTiming(1, { duration: POP_MS }),
      ),
    );
  }, [props.pops, reduceMotion, scale]);
  return (
    <Reanimated.View
      {...(props.accessibilityLabel === null
        ? { accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" }
        : {
            accessible: true,
            accessibilityRole: "image",
            accessibilityLabel: props.accessibilityLabel,
          })}
      style={[{ width: props.size, height: props.size }, style]}
    >
      {props.children}
    </Reanimated.View>
  );
}

function StaticFace(props: Omit<BotAvatarProps, "activity">) {
  const { avatar, size } = props;
  if (avatar.kind === "image") return <PictureFace {...props} assetId={avatar.assetId} />;
  if (avatar.kind === "emoji") {
    return <LetterFace text={avatar.emoji} size={size} backgroundColor={avatar.color} />;
  }
  return (
    <LetterFace
      text={firstLetter(props.displayName)}
      size={size}
      backgroundColor={characterRenderer?.colors.find((color) => color.id === avatar.color)?.value}
    />
  );
}

function PictureFace(props: Omit<BotAvatarProps, "activity"> & { readonly assetId: string }) {
  const stored = useAssetUrlState(
    props.environmentId,
    props.previewUri || props.botId === null
      ? null
      : { _tag: "bot-avatar", botId: props.botId, assetId: props.assetId },
  );
  const uri = props.previewUri || (stored._tag === "Success" ? stored.url : null);
  const [failedUri, setFailedUri] = useState<string | null>(null);
  if (uri === null || uri === failedUri) {
    return <LetterFace text={firstLetter(props.displayName)} size={props.size} />;
  }
  return (
    <Image
      source={{ uri }}
      contentFit="cover"
      onError={() => setFailedUri(uri)}
      style={{ width: props.size, height: props.size, borderRadius: props.size / 2 }}
      accessibilityIgnoresInvertColors
    />
  );
}

function LetterFace(props: {
  readonly text: string;
  readonly size: number;
  readonly backgroundColor?: string | undefined;
}) {
  return (
    <View
      className="items-center justify-center rounded-full bg-subtle-strong"
      style={{
        width: props.size,
        height: props.size,
        ...(props.backgroundColor ? { backgroundColor: props.backgroundColor } : {}),
      }}
    >
      <Text
        className="text-foreground"
        style={{
          fontSize: Math.round(props.size * 0.55),
          lineHeight: Math.round(props.size * 0.7),
        }}
      >
        {props.text}
      </Text>
    </View>
  );
}

function CharacterFace(props: {
  readonly renderer: BotCharacterRenderer;
  readonly shape: string;
  readonly color: string;
  readonly state: BotAvatarState;
  readonly size: number;
  readonly still: boolean;
}) {
  const { renderer, shape, color, state, size, still } = props;
  const [player] = useState(() =>
    renderer.createPlayer({ look: { shape, color }, state, size, still }),
  );
  const [markup, setMarkup] = useState(() => player.still());
  const reducedMotion = useReducedMotion();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the character player its frame, then draws it on animation frames while it plays and the app is active
  useEffect(() => {
    player.update({ look: { shape, color }, state, size, still });
    let request: number | null = null;
    let quiet: ReturnType<typeof setTimeout> | null = null;
    let previous: number | null = null;
    let due = 0;
    const tick = (now: number) => {
      request = null;
      if (previous === null) {
        previous = now;
        due = now + CHARACTER_FRAME_MS;
        setMarkup(player.still());
      } else if (now >= due - 1) {
        const next = player.step((now - previous) / 1000);
        previous = now;
        due = Math.max(due + CHARACTER_FRAME_MS, now);
        if (next !== null) setMarkup(next);
      }
      if (player.playing) request = requestAnimationFrame(tick);
      else rest();
    };
    const rest = () => {
      if (reducedMotion || quiet !== null) return;
      quiet = setTimeout(
        () => {
          quiet = null;
          if (player.fidget()) start();
          else rest();
        },
        QUIET_MIN_MS + Math.random() * QUIET_SPAN_MS,
      );
    };
    const start = () => {
      if (request !== null) return;
      previous = null;
      request = requestAnimationFrame(tick);
    };
    const stop = () => {
      if (request !== null) cancelAnimationFrame(request);
      if (quiet !== null) clearTimeout(quiet);
      request = null;
      quiet = null;
    };
    if (AppState.currentState === "active") start();
    const subscription = AppState.addEventListener("change", (appState) => {
      if (appState === "active") start();
      else stop();
    });
    return () => {
      stop();
      subscription.remove();
    };
  }, [player, shape, color, state, size, still, reducedMotion]);
  return <SvgXml xml={markup} width={size} height={size} />;
}

const MARK_CLASS: Record<BotAvatarMark, string> = {
  busy: "bottom-0 right-0 bg-primary",
  attention: "top-0 right-0 bg-warning",
  failed: "bottom-0 right-0 bg-danger",
  finished: "bottom-0 right-0 bg-adaptive-emerald-600-400",
};

function StatusMark(props: { readonly mark: BotAvatarMark | null; readonly size: number }) {
  if (props.mark === null) return null;
  const finished = props.mark === "finished";
  const markSize = Math.max(finished ? 10 : 6, Math.round(props.size * (finished ? 0.42 : 0.3)));
  return (
    <View
      className={cn("absolute items-center justify-center rounded-full", MARK_CLASS[props.mark])}
      style={{ width: markSize, height: markSize }}
    >
      {finished ? (
        <SymbolView
          name="checkmark"
          size={Math.round(markSize * 0.65)}
          tintColorClassName="accent-primary-foreground"
          type="monochrome"
          weight="bold"
        />
      ) : null}
    </View>
  );
}

const firstLetter = (name: string) => name.trim().slice(0, 1).toUpperCase();

/** What an avatar's state says to a screen reader; null while the bot is idle. */
export function botAvatarStateLabel(
  gt: ReturnType<typeof useGT>,
  state: BotAvatarState,
): string | null {
  switch (state) {
    case "idle":
      return null;
    case "arrived":
      return gt`Started working`;
    case "thinking":
      return gt({ context: "a bot's status" })`Thinking`;
    case "working":
      return gt({ context: "a bot's status" })`Working`;
    case "browsing":
      return gt`Browsing the web`;
    case "searching":
      return gt({ context: "a bot's status" })`Searching`;
    case "reading":
      return gt`Reading files`;
    case "viewing":
      return gt`Looking at an image`;
    case "editing":
      return gt`Editing files`;
    case "testing":
      return gt`Running tests`;
    case "building":
      return gt({ context: "a bot's status: building or installing" })`Building`;
    case "committing":
      return gt`Committing changes`;
    case "operating":
      return gt`Using a device`;
    case "delegating":
      return gt`Delegating work`;
    case "recalling":
      return gt`Recalling memories`;
    case "remembering":
      return gt`Saving a memory`;
    case "consulting":
      return gt`Consulting another bot`;
    case "handingOff":
      return gt`Handing off to another bot`;
    case "needsApproval":
      return gt`Waiting for your approval`;
    case "needsAnswer":
      return gt`Waiting for your answer`;
    case "failed":
      return gt({ context: "a bot's status" })`Failed`;
    case "finished":
      return gt({ context: "a bot's status" })`Finished`;
  }
}
