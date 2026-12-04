import {
  BOT_AVATAR_IMAGE_MAX_BYTES,
  BOT_AVATAR_IMAGE_MIME_TYPES,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import { uploadComposerAttachment } from "../../lib/attachmentUpload";
import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { uuidv4 } from "../../lib/uuid";

// An avatar is drawn at most a few dozen points wide, so a larger picture only costs bytes.
const BOT_PICTURE_EDGE = 512;
const BOT_PICTURE_JPEG_QUALITY = 0.85;

type BotPictureMimeType = (typeof BOT_AVATAR_IMAGE_MIME_TYPES)[number];

export interface BotPicture {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: BotPictureMimeType;
  readonly sizeBytes: number;
}

/** The picture's type when the server keeps it as it is, or null when it must be converted. */
export function keptBotPictureMimeType(
  mimeType: string | null | undefined,
  sizeBytes: number | null,
): BotPictureMimeType | null {
  if (sizeBytes === null || sizeBytes <= 0 || sizeBytes > BOT_AVATAR_IMAGE_MAX_BYTES) return null;
  const lower = mimeType?.toLowerCase();
  return BOT_AVATAR_IMAGE_MIME_TYPES.find((type) => type === lower) ?? null;
}

/**
 * Lets the user pick and crop one picture. Other formats, such as HEIC, and pictures over the
 * limit become a small JPEG. Resolves null when the user cancels.
 */
export async function pickBotPicture(): Promise<BotPicture | null> {
  const picker = await import("expo-image-picker");
  const endHandoff = beginForegroundHandoff();
  let result: Awaited<ReturnType<typeof picker.launchImageLibraryAsync>>;
  try {
    result = await picker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsEditing: true,
      aspect: [1, 1],
      base64: false,
      quality: 1,
      shouldDownloadFromNetwork: true,
    });
  } finally {
    endHandoff();
  }
  const asset = result.canceled ? undefined : result.assets[0];
  if (asset === undefined) return null;
  const { File } = await import("expo-file-system");
  const name = asset.fileName?.trim() || "picture";
  const sizeBytes = new File(asset.uri).size ?? asset.fileSize ?? null;
  const kept = keptBotPictureMimeType(asset.mimeType, sizeBytes);
  if (kept !== null && sizeBytes !== null) {
    return { uri: asset.uri, name, mimeType: kept, sizeBytes };
  }
  const uri = await renderBotPicture(asset.uri);
  const renderedBytes = new File(uri).size ?? 0;
  if (keptBotPictureMimeType("image/jpeg", renderedBytes) === null) {
    throw new Error(m(msg("This picture is too large. Pick a smaller one.")));
  }
  return {
    uri,
    name: `${name.replace(/\.[^.]+$/, "")}.jpg`,
    mimeType: "image/jpeg",
    sizeBytes: renderedBytes,
  };
}

async function renderBotPicture(uri: string): Promise<string> {
  const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
  let image = await ImageManipulator.manipulate(uri).renderAsync();
  try {
    if (Math.max(image.width, image.height) > BOT_PICTURE_EDGE) {
      const resized = await ImageManipulator.manipulate(image)
        .resize(
          image.width >= image.height ? { width: BOT_PICTURE_EDGE } : { height: BOT_PICTURE_EDGE },
        )
        .renderAsync();
      image.release();
      image = resized;
    }
    const saved = await image.saveAsync({
      format: SaveFormat.JPEG,
      compress: BOT_PICTURE_JPEG_QUALITY,
    });
    return saved.uri;
  } finally {
    image.release();
  }
}

/** Uploads the picture as a pending attachment; a bot save then keeps it as its avatar. */
export function uploadBotPicture(environmentId: EnvironmentId, picture: BotPicture) {
  return Effect.runPromise(
    uploadComposerAttachment(environmentId, {
      id: uuidv4(),
      type: "image",
      name: picture.name,
      mimeType: picture.mimeType,
      sizeBytes: picture.sizeBytes,
      previewUri: picture.uri,
      fileUri: picture.uri,
    }),
  );
}
