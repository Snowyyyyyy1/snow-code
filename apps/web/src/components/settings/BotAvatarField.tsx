import {
  BOT_AVATAR_IMAGE_MAX_BYTES,
  BOT_AVATAR_IMAGE_MIME_TYPES,
  BOT_AVATAR_MATERIALS,
  type BotAvatar as BotAvatarValue,
  type BotAvatarMaterial,
  botAvatarMaterial,
  type BotId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ImageUpIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { uploadStandaloneImage } from "../../lib/attachmentUploadQueue";
import { BotAvatar } from "../bots/BotAvatar";
import { useBotCharacterRenderer } from "../bots/botCharacterRenderer";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { BOT_AVATAR_COLORS, DEFAULT_BOT_AVATAR } from "./botsSettings.logic";

type EmojiAvatar = Extract<BotAvatarValue, { kind: "emoji" }>;
type CharacterAvatar = Extract<BotAvatarValue, { kind: "character" }>;

interface Picture {
  readonly assetId: string;
  /** A local copy of a picture picked here, shown until the saved one can be minted. */
  readonly previewUrl?: string;
}

const MAX_MEGABYTES = BOT_AVATAR_IMAGE_MAX_BYTES / (1024 * 1024);

// Large enough that each choice draws in its material.
const MATERIAL_PREVIEW_PX = 64;

const SWATCH_CLASSNAME =
  "size-6 cursor-pointer rounded-full outline-none ring-inset focus-visible:ring-2 focus-visible:ring-ring aria-checked:ring-2 aria-checked:ring-foreground";

/**
 * Picks a bot's avatar: an emoji on a color, an uploaded picture, or a character when this build
 * has a renderer. Each kind keeps its last choice, so switching back restores it.
 */
export function BotAvatarField({
  environmentId,
  botId,
  avatar,
  displayName,
  onChange,
  onUploadingChange,
}: {
  readonly environmentId: EnvironmentId;
  /** Null while the bot is being created, so only a picture picked here can show. */
  readonly botId: BotId | null;
  readonly avatar: BotAvatarValue;
  readonly displayName: string;
  readonly onChange: (avatar: BotAvatarValue) => void;
  readonly onUploadingChange: (uploading: boolean) => void;
}) {
  const gt = useGT();
  const renderer = useBotCharacterRenderer();
  const [kind, setKind] = useState<BotAvatarValue["kind"]>(avatar.kind);
  const [emoji, setEmoji] = useState<EmojiAvatar>(
    avatar.kind === "emoji" ? avatar : DEFAULT_BOT_AVATAR,
  );
  const [picture, setPicture] = useState<Picture | null>(
    avatar.kind === "image" ? { assetId: avatar.assetId } : null,
  );
  const [character, setCharacter] = useState<CharacterAvatar | null>(
    avatar.kind === "character" ? avatar : null,
  );
  const [uploading, setUploading] = useState(false);
  const [pictureError, setPictureError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const previewUrl = picture?.previewUrl;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- frees a picked picture's local copy once it is replaced or the field closes
  useEffect(() => {
    if (previewUrl === undefined) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const chooseEmoji = (next: EmojiAvatar) => {
    setEmoji(next);
    onChange(next);
  };
  const chooseCharacter = (next: CharacterAvatar) => {
    setCharacter(next);
    onChange(next);
  };
  const switchKind = (next: BotAvatarValue["kind"]) => {
    setKind(next);
    if (next === "emoji") onChange(emoji);
    else if (next === "image") {
      if (picture !== null) onChange({ kind: "image", assetId: picture.assetId });
    } else if (character !== null) onChange(character);
    else if (renderer && renderer.shapes[0] && renderer.colors[0]) {
      chooseCharacter({
        kind: "character",
        shape: renderer.shapes[0].id,
        color: renderer.colors[0].id,
      });
    }
  };
  const removePicture = () => {
    setPicture(null);
    setPictureError(null);
    setKind("emoji");
    onChange(emoji);
  };
  const pickPicture = async (file: File | undefined) => {
    if (file === undefined) return;
    const mimeType = BOT_AVATAR_IMAGE_MIME_TYPES.find((type) => type === file.type);
    if (mimeType === undefined) {
      setPictureError(gt`Pick a PNG, JPEG, WebP or GIF picture.`);
      return;
    }
    if (file.size > BOT_AVATAR_IMAGE_MAX_BYTES) {
      setPictureError(gt`Pick a picture of ${{ megabytes: MAX_MEGABYTES }} MB or less.`);
      return;
    }
    setPictureError(null);
    setUploading(true);
    onUploadingChange(true);
    const result = await uploadStandaloneImage({ environmentId, file, mimeType });
    setUploading(false);
    onUploadingChange(false);
    if ("error" in result) {
      setPictureError(result.error);
      return;
    }
    setPicture({ assetId: result.attachmentId, previewUrl: URL.createObjectURL(file) });
    setKind("image");
    onChange({ kind: "image", assetId: result.attachmentId });
  };

  return (
    <div className="space-y-3">
      <Label>{gt`Avatar`}</Label>
      <div className="flex items-start gap-4">
        <BotAvatar
          avatar={avatar}
          displayName={displayName}
          size="lg"
          {...(botId === null ? {} : { source: { environmentId, botId } })}
          {...(avatar.kind === "image" && picture?.assetId === avatar.assetId && previewUrl
            ? { previewUrl }
            : {})}
        />
        <div className="min-w-0 flex-1 space-y-3">
          <ToggleGroup
            aria-label={gt`Avatar type`}
            variant="segmented"
            value={[kind]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "emoji" || value === "image" || value === "character") {
                switchKind(value);
              }
            }}
          >
            {renderer ? (
              <Toggle value="character">
                <T context="avatar type: an animated figure">Character</T>
              </Toggle>
            ) : null}
            <Toggle value="image">
              <T context="avatar type: an uploaded image">Picture</T>
            </Toggle>
            <Toggle value="emoji">
              <T context="avatar type">Emoji</T>
            </Toggle>
          </ToggleGroup>
          {kind === "emoji" ? (
            <div className="flex flex-wrap items-center gap-3">
              <div className="w-20">
                <Input
                  aria-label={gt`Emoji`}
                  value={emoji.emoji}
                  maxLength={16}
                  onChange={(event) =>
                    chooseEmoji({
                      ...emoji,
                      emoji: event.target.value.trim() || DEFAULT_BOT_AVATAR.emoji,
                    })
                  }
                />
              </div>
              <div role="radiogroup" aria-label={gt`Color`} className="flex flex-wrap gap-1.5">
                {BOT_AVATAR_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    role="radio"
                    aria-checked={emoji.color === color}
                    aria-label={color}
                    className={SWATCH_CLASSNAME}
                    style={{ backgroundColor: color }}
                    onClick={() => chooseEmoji({ ...emoji, color })}
                  />
                ))}
              </div>
            </div>
          ) : kind === "image" ? (
            <div className="space-y-2">
              <input
                ref={fileInput}
                type="file"
                accept={BOT_AVATAR_IMAGE_MIME_TYPES.join(",")}
                aria-label={gt`Picture file`}
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  void pickPicture(file);
                }}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={uploading}
                  onClick={() => fileInput.current?.click()}
                >
                  <ImageUpIcon />
                  {uploading
                    ? gt`Uploading…`
                    : picture === null
                      ? gt`Choose picture`
                      : gt`Replace picture`}
                </Button>
                {picture !== null ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={uploading}
                    onClick={removePicture}
                  >
                    <Trash2Icon />
                    <T>Remove picture</T>
                  </Button>
                ) : null}
              </div>
              {pictureError === null ? (
                <p className="text-xs text-muted-foreground">
                  {gt`PNG, JPEG, WebP or GIF, up to ${{ megabytes: MAX_MEGABYTES }} MB.`}
                </p>
              ) : (
                <p role="alert" className="text-xs text-destructive">
                  {pictureError}
                </p>
              )}
            </div>
          ) : renderer && character !== null ? (
            <div className="space-y-3">
              <div role="radiogroup" aria-label={gt`Character`} className="flex flex-wrap gap-1.5">
                {renderer.shapes.map((shape) => (
                  <button
                    key={shape.id}
                    type="button"
                    role="radio"
                    aria-checked={character.shape === shape.id}
                    aria-label={shape.label}
                    className="cursor-pointer rounded-lg p-1 outline-none ring-inset hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-checked:bg-muted aria-checked:ring-2 aria-checked:ring-foreground"
                    onClick={() => chooseCharacter({ ...character, shape: shape.id })}
                  >
                    <BotAvatar
                      avatar={{ kind: "character", shape: shape.id, color: character.color }}
                      displayName={displayName}
                      size="md"
                    />
                  </button>
                ))}
              </div>
              <div role="radiogroup" aria-label={gt`Color`} className="flex flex-wrap gap-1.5">
                {renderer.colors.map((color) => (
                  <button
                    key={color.id}
                    type="button"
                    role="radio"
                    aria-checked={character.color === color.id}
                    aria-label={color.label}
                    className={SWATCH_CLASSNAME}
                    style={{ backgroundColor: color.value }}
                    onClick={() => chooseCharacter({ ...character, color: color.id })}
                  />
                ))}
              </div>
              <div role="radiogroup" aria-label={gt`Material`} className="flex flex-wrap gap-1.5">
                {BOT_AVATAR_MATERIALS.map((material) => (
                  <button
                    key={material}
                    type="button"
                    role="radio"
                    aria-checked={botAvatarMaterial(character) === material}
                    className="flex cursor-pointer flex-col items-center gap-1 rounded-lg p-1.5 text-xs text-muted-foreground outline-none ring-inset hover:text-foreground hover:ring-1 hover:ring-border focus-visible:ring-2 focus-visible:ring-ring aria-checked:text-foreground aria-checked:ring-2 aria-checked:ring-foreground"
                    onClick={() => chooseCharacter({ ...character, material })}
                  >
                    <BotAvatar
                      avatar={{ ...character, material }}
                      displayName={displayName}
                      size={MATERIAL_PREVIEW_PX}
                    />
                    {materialLabel(gt, material)}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function materialLabel(gt: ReturnType<typeof useGT>, material: BotAvatarMaterial): string {
  switch (material) {
    case "solid":
      return gt({ context: "bot avatar material: the character's own drawing" })`Solid`;
    case "ascii":
      return gt({ context: "bot avatar material: drawn in ASCII characters" })`ASCII`;
    case "braille":
      return gt({ context: "bot avatar material: drawn in braille dots" })`Braille`;
  }
}
