import { DEFAULT_BOT_AVATAR } from "@t3tools/client-runtime/bots";
import type { BotAvatar } from "@t3tools/contracts";

export type BotAvatarKind = BotAvatar["kind"];
type EmojiAvatar = Extract<BotAvatar, { kind: "emoji" }>;
type PictureAvatar = Extract<BotAvatar, { kind: "image" }>;
type CharacterAvatar = Extract<BotAvatar, { kind: "character" }>;

/** The avatar field beside the draft: the kind on screen, and each kind's last value this edit. */
export interface BotAvatarChoice {
  readonly kind: BotAvatarKind;
  readonly emoji: EmojiAvatar | null;
  readonly picture: PictureAvatar | null;
  readonly character: CharacterAvatar | null;
  /** The picked picture's local file, shown until the upload is saved with the bot. */
  readonly previewUri: string | null;
  readonly uploading: boolean;
}

export function botAvatarChoice(avatar: BotAvatar): BotAvatarChoice {
  return remember(
    {
      kind: avatar.kind,
      emoji: null,
      picture: null,
      character: null,
      previewUri: null,
      uploading: false,
    },
    avatar,
  );
}

function remember(choice: BotAvatarChoice, avatar: BotAvatar): BotAvatarChoice {
  switch (avatar.kind) {
    case "emoji":
      return { ...choice, emoji: avatar };
    case "image":
      return { ...choice, picture: avatar };
    case "character":
      return { ...choice, character: avatar };
  }
}

/**
 * Shows another kind. The draft takes that kind's last value; a picture kind with no picture yet
 * keeps the draft as it is until one uploads.
 */
export function chooseBotAvatarKind(
  choice: BotAvatarChoice,
  current: BotAvatar,
  kind: BotAvatarKind,
  firstCharacter: CharacterAvatar | null,
): { readonly choice: BotAvatarChoice; readonly avatar: BotAvatar } {
  const remembered = remember(choice, current);
  const avatar =
    kind === "emoji"
      ? (remembered.emoji ?? DEFAULT_BOT_AVATAR)
      : kind === "image"
        ? remembered.picture
        : (remembered.character ?? firstCharacter);
  return { choice: { ...remembered, kind }, avatar: avatar ?? current };
}

/** Keeps an uploaded picture; it becomes the avatar unless another kind is on screen by now. */
export function chooseBotPicture(
  choice: BotAvatarChoice,
  current: BotAvatar,
  assetId: string,
  previewUri: string,
): { readonly choice: BotAvatarChoice; readonly avatar: BotAvatar } {
  const picture: PictureAvatar = { kind: "image", assetId };
  return {
    choice: { ...choice, picture, previewUri, uploading: false },
    avatar: choice.kind === "image" ? picture : current,
  };
}

/** Drops the picture and goes back to the emoji. */
export function removeBotPicture(choice: BotAvatarChoice): {
  readonly choice: BotAvatarChoice;
  readonly avatar: BotAvatar;
} {
  const avatar = choice.emoji ?? DEFAULT_BOT_AVATAR;
  return {
    choice: { ...choice, kind: "emoji", emoji: avatar, picture: null, previewUri: null },
    avatar,
  };
}

export type BotAvatarProblem = "emoji-required" | "picture-required" | "picture-uploading";

/** Why the draft's avatar cannot save as the kind on screen, or null when it can. */
export function botAvatarProblem(
  choice: BotAvatarChoice,
  avatar: BotAvatar,
): BotAvatarProblem | null {
  switch (choice.kind) {
    case "emoji":
      return avatar.kind === "emoji" && avatar.emoji.trim() ? null : "emoji-required";
    case "image":
      if (choice.uploading) return "picture-uploading";
      return avatar.kind === "image" ? null : "picture-required";
    case "character":
      return null;
  }
}
