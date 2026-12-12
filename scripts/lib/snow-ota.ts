// oxlint-disable effecttsgo/node-builtin-import -- Node crypto provides SHA-256/MD5 asset digests and RSA-SHA256 Expo Updates code signing.
import * as NodeCrypto from "node:crypto";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const OtaChannel = Schema.Literals(["prod", "preview"]);
export type OtaChannel = typeof OtaChannel.Type;

export const OtaPlatform = Schema.Literals(["ios", "android"]);
export type OtaPlatform = typeof OtaPlatform.Type;

export const OtaPlatformTarget = Schema.Literals(["ios", "android", "all"]);
export type OtaPlatformTarget = typeof OtaPlatformTarget.Type;

export const ExpoExportAssetSchema = Schema.Struct({
  path: Schema.NonEmptyString,
  ext: Schema.String,
});

export const ExpoExportPlatformMetadataSchema = Schema.Struct({
  bundle: Schema.NonEmptyString,
  assets: Schema.Array(ExpoExportAssetSchema),
});

export const ExpoExportMetadataSchema = Schema.Struct({
  version: Schema.Number,
  bundler: Schema.String,
  fileMetadata: Schema.Struct({
    ios: Schema.optional(ExpoExportPlatformMetadataSchema),
    android: Schema.optional(ExpoExportPlatformMetadataSchema),
  }),
});
export type ExpoExportMetadata = typeof ExpoExportMetadataSchema.Type;

export interface ExpoUpdatesAsset {
  readonly hash: string;
  readonly key: string;
  readonly fileExtension: string;
  readonly contentType: string;
  readonly url: string;
}

export interface ExpoUpdatesManifest {
  readonly id: string;
  readonly createdAt: string;
  readonly runtimeVersion: string;
  readonly launchAsset: ExpoUpdatesAsset;
  readonly assets: ReadonlyArray<ExpoUpdatesAsset>;
  readonly metadata: Readonly<Record<string, string>>;
  readonly extra: {
    readonly expoClient: Readonly<Record<string, unknown>>;
  };
}

export interface OtaManifestHeaders {
  readonly "content-type": string;
  readonly "expo-protocol-version": "1";
  readonly "expo-sfv-version": "0";
  readonly "cache-control": string;
  readonly "expo-signature"?: string;
}

export interface BuiltPlatformOtaPackage {
  readonly channel: OtaChannel;
  readonly platform: OtaPlatform;
  readonly runtimeVersion: string;
  readonly updateId: string;
  readonly createdAt: string;
  readonly manifestPath: string;
  readonly signaturePath: string | undefined;
  readonly headersPath: string;
  readonly manifestJson: string;
  readonly manifest: ExpoUpdatesManifest;
  readonly headers: OtaManifestHeaders;
  readonly bundleSizeBytes: number;
  readonly assetCount: number;
  readonly signed: boolean;
}

export class InvalidOtaBaseUrlError extends Schema.TaggedError<InvalidOtaBaseUrlError>()(
  "InvalidOtaBaseUrlError",
  {
    rawUrl: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid OTA base URL '${this.rawUrl}': ${this.reason}`;
  }
}

export class SnowOtaExportMetadataError extends Schema.TaggedError<SnowOtaExportMetadataError>()(
  "SnowOtaExportMetadataError",
  {
    operation: Schema.Literals(["read", "decode", "missing-platform"]),
    targetPath: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to process Expo export metadata (${this.operation}) at ${this.targetPath}.`;
  }
}

export class SnowOtaFileError extends Schema.TaggedError<SnowOtaFileError>()("SnowOtaFileError", {
  operation: Schema.String,
  targetPath: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to ${this.operation} at ${this.targetPath}.`;
  }
}

export class SnowOtaSigningError extends Schema.TaggedError<SnowOtaSigningError>()(
  "SnowOtaSigningError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to sign OTA manifest: ${this.reason}`;
  }
}

const EXPO_SIGNATURE_ALGORITHM = "rsa-v1_5-sha256";
const decodeExportMetadata = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ExpoExportMetadataSchema),
);
const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".hbc": "application/javascript",
  ".js": "application/javascript",
  ".bundle": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
};

export function expandPlatforms(target: OtaPlatformTarget): readonly OtaPlatform[] {
  return target === "all" ? ["ios", "android"] : [target];
}

export function channelToAppVariant(channel: OtaChannel): "production" | "preview" {
  return channel === "prod" ? "production" : "preview";
}

export const normalizeBaseUrl = (rawUrl: string) =>
  Effect.suspend(() => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return Effect.fail(
        new InvalidOtaBaseUrlError({
          rawUrl,
          reason: "must be a valid http(s) URL.",
        }),
      );
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return Effect.fail(
        new InvalidOtaBaseUrlError({
          rawUrl,
          reason: "protocol must be http or https.",
        }),
      );
    }
    const normalized = parsed.toString().replace(/\/+$/, "");
    return Effect.succeed(normalized);
  });

export function sha256Base64Url(data: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(data).digest("base64url");
}

export function md5Hex(data: Uint8Array): string {
  return NodeCrypto.createHash("md5").update(data).digest("hex");
}

export function normalizeExtension(ext: string): string {
  const trimmed = ext.trim().toLowerCase();
  if (!trimmed) return "";
  return trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
}

export function contentTypeForExtension(ext: string): string {
  return CONTENT_TYPES[normalizeExtension(ext)] ?? "application/octet-stream";
}

function escapeStructuredFieldString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function signManifestPayload(
  manifestJson: string,
  privateKeyPem: string,
  keyId = "main",
): string {
  const signature = NodeCrypto.sign("sha256", Buffer.from(manifestJson, "utf8"), {
    key: privateKeyPem,
    padding: NodeCrypto.constants.RSA_PKCS1_PADDING,
  }).toString("base64");

  return [
    `sig="${escapeStructuredFieldString(signature)}"`,
    `keyid="${escapeStructuredFieldString(keyId)}"`,
    `alg="${EXPO_SIGNATURE_ALGORITHM}"`,
  ].join(", ");
}

function parseStructuredFieldStrings(header: string): Record<string, string> | null {
  const result: Record<string, string> = {};
  const pattern = /(?:^|,\s*)([a-z0-9_-]+)="((?:\\.|[^"\\])*)"/gi;
  let consumed = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(header)) !== null) {
    if (match.index !== consumed) return null;
    consumed = pattern.lastIndex;
    const key = match[1];
    const rawValue = match[2];
    if (key === undefined || rawValue === undefined) return null;
    result[key.toLowerCase()] = rawValue.replace(/\\(.)/g, "$1");
  }
  return consumed === header.trim().length ? result : null;
}

export function verifyManifestSignature(
  manifestJson: string,
  signatureHeader: string,
  publicKeyOrCertificatePem: string,
  expectedKeyId?: string,
): boolean {
  const parsed = parseStructuredFieldStrings(signatureHeader.trim());
  if (!parsed) return false;
  if (parsed.alg !== EXPO_SIGNATURE_ALGORITHM) return false;
  if (expectedKeyId !== undefined && parsed.keyid !== expectedKeyId) return false;
  const sig = parsed.sig;
  if (!sig) return false;

  try {
    return NodeCrypto.verify(
      "sha256",
      Buffer.from(manifestJson, "utf8"),
      {
        key: publicKeyOrCertificatePem,
        padding: NodeCrypto.constants.RSA_PKCS1_PADDING,
      },
      Buffer.from(sig, "base64"),
    );
  } catch {
    return false;
  }
}

export function matchRuntimeVersion(
  requestedRuntimeVersion: string,
  availableRuntimeVersions: ReadonlyArray<string>,
): string | null {
  const trimmed = requestedRuntimeVersion.trim();
  if (!trimmed) return null;
  return availableRuntimeVersions.includes(trimmed) ? trimmed : null;
}

export function buildManifestHeaders(signature?: string): OtaManifestHeaders {
  return {
    "content-type": "application/expo+json; charset=utf-8",
    "expo-protocol-version": "1",
    "expo-sfv-version": "0",
    "cache-control": "private, max-age=0",
    ...(signature ? { "expo-signature": signature } : {}),
  };
}

export interface BuildPlatformOtaPackageInput {
  readonly exportDir: string;
  readonly outDir: string;
  readonly channel: OtaChannel;
  readonly platform: OtaPlatform;
  readonly runtimeVersion: string;
  readonly baseUrl: string;
  readonly expoClient: Readonly<Record<string, unknown>>;
  readonly privateKeyPem?: string | undefined;
  readonly keyId?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly updateId?: string | undefined;
}

export const buildPlatformOtaPackage = Effect.fn("snowOta.buildPlatformOtaPackage")(function* (
  input: BuildPlatformOtaPackageInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseUrl = yield* normalizeBaseUrl(input.baseUrl);
  const metadataPath = path.join(input.exportDir, "metadata.json");

  const metadataRaw = yield* fs.readFileString(metadataPath).pipe(
    Effect.mapError(
      (cause) =>
        new SnowOtaExportMetadataError({
          operation: "read",
          targetPath: metadataPath,
          cause,
        }),
    ),
  );
  const metadata = yield* decodeExportMetadata(metadataRaw).pipe(
    Effect.mapError(
      (cause) =>
        new SnowOtaExportMetadataError({
          operation: "decode",
          targetPath: metadataPath,
          cause,
        }),
    ),
  );

  const platformMeta = metadata.fileMetadata[input.platform];
  if (!platformMeta) {
    return yield* new SnowOtaExportMetadataError({
      operation: "missing-platform",
      targetPath: `${metadataPath}#fileMetadata.${input.platform}`,
    });
  }

  const platformOutDir = path.join(
    input.outDir,
    input.channel,
    input.runtimeVersion,
    input.platform,
  );
  const bundlesOutDir = path.join(platformOutDir, "bundles");
  const assetsOutDir = path.join(platformOutDir, "assets");
  const platformBaseUrl = `${baseUrl}/${input.channel}/${input.runtimeVersion}/${input.platform}`;

  yield* fs.makeDirectory(bundlesOutDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new SnowOtaFileError({
          operation: "create bundles directory",
          targetPath: bundlesOutDir,
          cause,
        }),
    ),
  );
  yield* fs.makeDirectory(assetsOutDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new SnowOtaFileError({
          operation: "create assets directory",
          targetPath: assetsOutDir,
          cause,
        }),
    ),
  );

  const bundleSourcePath = path.join(input.exportDir, platformMeta.bundle);
  const bundleBytes = yield* fs.readFile(bundleSourcePath).pipe(
    Effect.mapError(
      (cause) =>
        new SnowOtaFileError({
          operation: "read launch bundle",
          targetPath: bundleSourcePath,
          cause,
        }),
    ),
  );
  const bundleHash = sha256Base64Url(bundleBytes);
  const bundleKey = md5Hex(bundleBytes);
  const bundleExt = normalizeExtension(path.extname(platformMeta.bundle)) || ".bundle";
  const bundleFileName = `${bundleKey}${bundleExt}`;
  const bundleDestPath = path.join(bundlesOutDir, bundleFileName);

  yield* fs.writeFile(bundleDestPath, bundleBytes).pipe(
    Effect.mapError(
      (cause) =>
        new SnowOtaFileError({
          operation: "write launch bundle",
          targetPath: bundleDestPath,
          cause,
        }),
    ),
  );

  const launchAsset: ExpoUpdatesAsset = {
    hash: bundleHash,
    key: bundleKey,
    fileExtension: ".bundle",
    contentType: "application/javascript",
    url: `${platformBaseUrl}/bundles/${bundleFileName}`,
  };

  const assets: ExpoUpdatesAsset[] = [];
  const seenKeys = new Set<string>();
  for (const assetEntry of platformMeta.assets) {
    const assetSourcePath = path.join(input.exportDir, assetEntry.path);
    const assetBytes = yield* fs.readFile(assetSourcePath).pipe(
      Effect.mapError(
        (cause) =>
          new SnowOtaFileError({
            operation: "read exported asset",
            targetPath: assetSourcePath,
            cause,
          }),
      ),
    );
    const key = md5Hex(assetBytes);
    const fileExtension = normalizeExtension(assetEntry.ext);
    const dedupeKey = `${key}:${fileExtension}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const fileName = `${key}${fileExtension}`;
    const assetDestPath = path.join(assetsOutDir, fileName);
    yield* fs.writeFile(assetDestPath, assetBytes).pipe(
      Effect.mapError(
        (cause) =>
          new SnowOtaFileError({
            operation: "write static asset",
            targetPath: assetDestPath,
            cause,
          }),
      ),
    );

    assets.push({
      hash: sha256Base64Url(assetBytes),
      key,
      fileExtension: fileExtension || ".bin",
      contentType: contentTypeForExtension(fileExtension),
      url: `${platformBaseUrl}/assets/${fileName}`,
    });
  }

  const updateId = input.updateId ?? NodeCrypto.randomUUID();
  const createdAt = input.createdAt ?? DateTime.formatIso(yield* DateTime.now);
  const manifest: ExpoUpdatesManifest = {
    id: updateId,
    createdAt,
    runtimeVersion: input.runtimeVersion,
    launchAsset,
    assets,
    metadata: {
      channel: input.channel,
      platform: input.platform,
    },
    extra: {
      expoClient: input.expoClient,
    },
  };

  const manifestPath = path.join(platformOutDir, "manifest.json");
  const manifestJson = yield* encodePrettyJson(manifest).pipe(
    Effect.mapError(
      (cause) =>
        new SnowOtaFileError({
          operation: "encode manifest.json",
          targetPath: manifestPath,
          cause,
        }),
    ),
  );
  yield* fs.writeFileString(manifestPath, manifestJson).pipe(
    Effect.mapError(
      (cause) =>
        new SnowOtaFileError({
          operation: "write manifest.json",
          targetPath: manifestPath,
          cause,
        }),
    ),
  );

  let signatureHeader: string | undefined;
  let signaturePath: string | undefined;
  if (input.privateKeyPem) {
    signatureHeader = yield* Effect.try({
      try: () => signManifestPayload(manifestJson, input.privateKeyPem!, input.keyId ?? "main"),
      catch: (cause) =>
        new SnowOtaSigningError({
          reason: "invalid RSA private key or signing failure",
          cause,
        }),
    });
    signaturePath = path.join(platformOutDir, "manifest.sig");
    yield* fs.writeFileString(signaturePath, `${signatureHeader}\n`).pipe(
      Effect.mapError(
        (cause) =>
          new SnowOtaFileError({
            operation: "write manifest.sig",
            targetPath: signaturePath!,
            cause,
          }),
      ),
    );
  }

  const headers = buildManifestHeaders(signatureHeader);
  const headersPath = path.join(platformOutDir, "headers.json");
  const headersJson = yield* encodePrettyJson(headers).pipe(
    Effect.mapError(
      (cause) =>
        new SnowOtaFileError({
          operation: "encode headers.json",
          targetPath: headersPath,
          cause,
        }),
    ),
  );
  yield* fs.writeFileString(headersPath, `${headersJson}\n`).pipe(
    Effect.mapError(
      (cause) =>
        new SnowOtaFileError({
          operation: "write headers.json",
          targetPath: headersPath,
          cause,
        }),
    ),
  );

  return {
    channel: input.channel,
    platform: input.platform,
    runtimeVersion: input.runtimeVersion,
    updateId,
    createdAt,
    manifestPath,
    signaturePath,
    headersPath,
    manifestJson,
    manifest,
    headers,
    bundleSizeBytes: bundleBytes.byteLength,
    assetCount: assets.length,
    signed: signatureHeader !== undefined,
  } satisfies BuiltPlatformOtaPackage;
});
