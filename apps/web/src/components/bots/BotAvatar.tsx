import type { BotCharacterHandle, BotCharacterRenderer } from "@t3tools/bot-character";
import {
  BOT_ACTIVITY_BEAT_MS,
  type BotActivity,
  type BotActivityBeat,
  botActivityBeat,
  type BotAvatarState,
  type BotCharacterFrame,
} from "@t3tools/client-runtime/bot-activity";
import {
  type BotAvatar as BotAvatarValue,
  type BotAvatarMaterial,
  botAvatarMaterial,
  migrateBotAvatar,
  type BotId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { useAssetUrlState } from "~/assets/assetUrls";
import { cn } from "~/lib/utils";
import { attachMaterial } from "./avatarMaterialLoop";
import { useBotCharacterRenderer } from "./botCharacterRenderer";

const SIZES = {
  xs: { px: 16, className: "size-4 text-2xs", mark: "size-1.5" },
  sm: { px: 20, className: "size-5 text-xs", mark: "size-2" },
  base: { px: 24, className: "size-6 text-sm", mark: "size-2" },
  md: { px: 32, className: "size-8 text-base", mark: "size-2.5" },
  lg: { px: 56, className: "size-14 text-2xl", mark: "size-3.5" },
} as const;

/** A preset, or pixels for a seat the user sizes. */
export type BotAvatarSize = keyof typeof SIZES | number;

// A pixel size scales the lg preset: a 24px emoji and a 14px mark on a 56px face.
const EMOJI_SHARE = 24 / 56;
const MARK_SHARE = 14 / 56;

const boxOf = (size: BotAvatarSize) => {
  if (typeof size !== "number") return { ...SIZES[size], style: undefined, markStyle: undefined };
  const mark = Math.round(size * MARK_SHARE);
  return {
    px: size,
    className: undefined,
    style: { width: size, height: size, fontSize: Math.round(size * EMOJI_SHARE) },
    mark: undefined,
    markStyle: { width: mark, height: mark },
  };
};

// Below this a character's motion is illegible, so it rests and gets the same marks as a picture.
const CHARACTER_MOTION_MIN_PX = 28;
// Below this a text material holds under ten glyph columns and reads as stray symbols, so it draws solid.
const MATERIAL_MIN_PX = 48;

const initial = (displayName: string) => displayName.slice(0, 1).toUpperCase();

/** The activity on screen: a beat plays for `BOT_ACTIVITY_BEAT_MS` when work starts or ends. */
function useBotAvatarState(activity: BotActivity, from: BotActivity | undefined): BotAvatarState {
  const [shown, setShown] = useState(from ?? activity);
  const [beat, setBeat] = useState<BotActivityBeat | null>(null);
  if (shown !== activity) {
    setShown(activity);
    setBeat(botActivityBeat(shown, activity));
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a one-shot timer ends the beat
  useEffect(() => {
    if (beat === null) return;
    const timer = setTimeout(() => setBeat(null), BOT_ACTIVITY_BEAT_MS);
    return () => clearTimeout(timer);
  }, [beat]);
  return beat ?? activity;
}

export interface BotAvatarProps {
  readonly avatar: BotAvatarValue;
  readonly displayName: string;
  /** Where a picture is minted. A picture without it, or one that fails to load, shows the letter. */
  readonly source?: { readonly environmentId: EnvironmentId; readonly botId: BotId };
  /** Shown in place of the stored picture, such as a pending upload's local copy. */
  readonly previewUrl?: string;
  readonly activity?: BotActivity;
  /** What it last showed in another seat, so the move still plays the beat between the two. */
  readonly from?: BotActivity | undefined;
  readonly size?: BotAvatarSize;
}

/** An emoji, a picture or a character, with a mark for what the bot is doing. */
export function BotAvatar({
  avatar: storedAvatar,
  displayName,
  source,
  previewUrl,
  activity = "idle",
  from,
  size = "sm",
}: BotAvatarProps) {
  const state = useBotAvatarState(activity, from);
  const avatar = migrateBotAvatar(storedAvatar);
  if (avatar.kind === "character") {
    return (
      <CharacterAvatar
        look={avatar}
        displayName={displayName}
        activity={activity}
        state={state}
        size={size}
      />
    );
  }
  return (
    <AvatarFrame
      size={size}
      activity={activity}
      state={state}
      style={avatar.kind === "emoji" ? { backgroundColor: avatar.color } : undefined}
    >
      {avatar.kind === "emoji" ? (
        avatar.emoji
      ) : (
        <Picture
          source={source}
          assetId={avatar.assetId}
          previewUrl={previewUrl}
          displayName={displayName}
        />
      )}
    </AvatarFrame>
  );
}

function AvatarFrame({
  size,
  activity,
  state,
  marked = true,
  plain = false,
  style,
  children,
}: {
  readonly size: BotAvatarSize;
  readonly activity: BotActivity;
  readonly state: BotAvatarState;
  /** False where the face shows the activity itself. */
  readonly marked?: boolean;
  /** Drops the disc behind the face, for a character that draws its own outline. */
  readonly plain?: boolean;
  readonly style?: CSSProperties | undefined;
  readonly children: ReactNode;
}) {
  const box = boxOf(size);
  return (
    <span className={cn("relative inline-flex shrink-0", box.className)} style={box.style}>
      <span
        aria-hidden
        className={cn(
          "inline-flex size-full select-none items-center justify-center leading-none",
          !plain && "overflow-hidden rounded-full bg-muted",
          marked && state === "arrived" && "motion-safe:animate-avatar-pop",
        )}
        style={style}
      >
        {children}
      </span>
      {marked && (state === "finished" || activity !== "idle") ? (
        <ActivityMark activity={activity} finished={state === "finished"} size={size} />
      ) : null}
    </span>
  );
}

function ActivityMark({
  activity,
  finished,
  size,
}: {
  readonly activity: BotActivity;
  readonly finished: boolean;
  readonly size: BotAvatarSize;
}) {
  const gt = useGT();
  const mark = finished
    ? { label: gt({ context: "bot status" })`Finished`, className: "bottom-0 bg-success" }
    : activity === "needsApproval"
      ? { label: gt({ context: "bot status" })`Needs approval`, className: "top-0 bg-warning" }
      : activity === "needsAnswer"
        ? { label: gt({ context: "bot status" })`Needs an answer`, className: "top-0 bg-warning" }
        : activity === "failed"
          ? { label: gt({ context: "bot status" })`Failed`, className: "bottom-0 bg-destructive" }
          : { label: busyLabel(gt, activity), className: "bottom-0 bg-primary" };
  if (mark.label === null) return null;
  const box = boxOf(size);
  return (
    <span
      role="img"
      aria-label={mark.label}
      className={cn(
        "absolute -right-px inline-flex items-center justify-center rounded-full text-success-foreground ring-1 ring-background",
        box.mark,
        mark.className,
      )}
      style={box.markStyle}
    >
      {finished ? <CheckIcon aria-hidden className="size-full p-px" strokeWidth={4} /> : null}
    </span>
  );
}

function busyLabel(gt: ReturnType<typeof useGT>, activity: BotActivity): string | null {
  switch (activity) {
    case "thinking":
      return gt({ context: "bot status" })`Thinking`;
    case "working":
      return gt({ context: "bot status" })`Working`;
    case "browsing":
      return gt({ context: "bot status: searching or reading the web" })`Browsing`;
    case "searching":
      return gt({ context: "bot status" })`Searching`;
    case "reading":
      return gt({ context: "bot status: reading files" })`Reading`;
    case "viewing":
      return gt({ context: "bot status: looking at an image or screenshot" })`Looking`;
    case "editing":
      return gt({ context: "bot status: changing files" })`Editing`;
    case "testing":
      return gt({ context: "bot status: running tests or checks" })`Testing`;
    case "building":
      return gt({ context: "bot status: building or installing" })`Building`;
    case "committing":
      return gt({ context: "bot status: committing or pushing with git" })`Committing`;
    case "operating":
      return gt({ context: "bot status: controlling a device or computer" })`Using a device`;
    case "delegating":
      return gt({ context: "bot status: starting threads or subagents" })`Delegating`;
    case "recalling":
      return gt({ context: "bot status: reading its memory" })`Recalling`;
    case "remembering":
      return gt({ context: "bot status: writing its memory" })`Remembering`;
    case "consulting":
      return gt({ context: "bot status: asking another bot" })`Consulting`;
    case "handingOff":
      return gt({ context: "bot status: passing work to another bot" })`Handing off`;
    default:
      return null;
  }
}

function Picture({
  source,
  assetId,
  previewUrl,
  displayName,
}: {
  readonly source: BotAvatarProps["source"];
  readonly assetId: string;
  readonly previewUrl: string | undefined;
  readonly displayName: string;
}) {
  const minted = useAssetUrlState(
    previewUrl === undefined && source !== undefined ? source.environmentId : null,
    previewUrl === undefined && source !== undefined
      ? { _tag: "bot-avatar", botId: source.botId, assetId }
      : null,
  );
  const url = previewUrl ?? (minted._tag === "Success" ? minted.url : null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (url === null || url === failedUrl) return initial(displayName);
  return (
    <img
      src={url}
      alt=""
      draggable={false}
      className="size-full object-cover"
      onError={() => setFailedUrl(url)}
    />
  );
}

function CharacterAvatar({
  look,
  displayName,
  activity,
  state,
  size,
}: {
  readonly look: Extract<BotAvatarValue, { kind: "character" }>;
  readonly displayName: string;
  readonly activity: BotActivity;
  readonly state: BotAvatarState;
  readonly size: BotAvatarSize;
}) {
  const renderer = useBotCharacterRenderer();
  if (!renderer || !renderer.shapes.some((shape) => shape.id === look.shape)) {
    const color = renderer?.colors.find((option) => option.id === look.color)?.value;
    return (
      <AvatarFrame
        size={size}
        activity={activity}
        state={state}
        style={color === undefined ? undefined : { backgroundColor: color }}
      >
        {initial(displayName)}
      </AvatarFrame>
    );
  }
  const { px } = boxOf(size);
  const moves = px >= CHARACTER_MOTION_MIN_PX;
  return (
    <AvatarFrame size={size} activity={activity} state={state} marked={!moves} plain>
      <Character
        renderer={renderer}
        material={px >= MATERIAL_MIN_PX ? botAvatarMaterial(look) : "solid"}
        frame={{
          look: { shape: look.shape, color: look.color },
          state: moves ? state : "idle",
          size: px,
        }}
      />
    </AvatarFrame>
  );
}

function Character({
  renderer,
  material,
  frame,
}: {
  readonly renderer: BotCharacterRenderer;
  readonly material: BotAvatarMaterial;
  readonly frame: BotCharacterFrame;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const handle = useRef<BotCharacterHandle | null>(null);
  const drawn = useRef<BotCharacterFrame | null>(null);
  const mount = useEffectEvent((element: HTMLElement) => {
    drawn.current = frame;
    return renderer.mount(element, frame);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the renderer owns this span's children until unmount
  useEffect(() => {
    if (host.current === null) return;
    const mounted = mount(host.current);
    handle.current = mounted;
    return () => {
      handle.current = null;
      mounted.destroy();
    };
  }, []);
  const {
    look: { shape, color },
    state,
    size,
  } = frame;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the mounted renderer each new frame
  useEffect(() => {
    const previous = drawn.current;
    if (
      handle.current === null ||
      (previous !== null &&
        previous.look.shape === shape &&
        previous.look.color === color &&
        previous.state === state &&
        previous.size === size)
    ) {
      return;
    }
    const next = { look: { shape, color }, state, size };
    drawn.current = next;
    handle.current.update(next);
  }, [shape, color, state, size]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- copies the hidden character into the canvas as text
  useEffect(() => {
    if (material === "solid" || host.current === null || canvas.current === null) return;
    return attachMaterial({ host: host.current, canvas: canvas.current, material, size });
  }, [material, size]);
  // The host stays the first child whatever the material, so the mounted character survives a switch.
  return (
    <span className="relative block size-full">
      <span ref={host} className={cn("block size-full", material !== "solid" && "invisible")} />
      {material === "solid" ? null : <canvas ref={canvas} className="absolute inset-0 size-full" />}
    </span>
  );
}
