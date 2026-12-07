import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/** One upload carries the whole bundle, as it does a thread's git bundle. */
export const MAX_BOT_BUNDLE_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;

const MAGIC = new TextEncoder().encode("T3BOT01\n");
const HEADER_LENGTH_BYTES = 4;
// The environment writes bot.json itself: a bot's record names threads and links of its own.
const SKIPPED_ROOT_FILES = new Set(["bot.json"]);

const BundleHeader = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      executable: Schema.Boolean,
    }),
  ),
});
type BundleHeader = typeof BundleHeader.Type;
const decodeHeader = Schema.decodeUnknownExit(Schema.fromJsonString(BundleHeader));
const encodeHeader = Schema.encodeEffect(Schema.fromJsonString(BundleHeader));

export class BotBundleError extends Schema.TaggedError<BotBundleError>()("BotBundleError", {
  reason: Schema.Literals(["too_large", "invalid", "io"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const io = (message: string) => (cause: unknown) =>
  new BotBundleError({ reason: "io", message, cause });
const invalid = (message: string) => new BotBundleError({ reason: "invalid", message });
const tooLarge = new BotBundleError({
  reason: "too_large",
  message: `The bot's folder is over ${MAX_BOT_BUNDLE_BYTES / 1024 / 1024} MiB. Make its workspace smaller, then move it.`,
});

/** A path inside the bundle: relative, forward slashes, no `.` or `..` segment. */
const isSafeRelativePath = (relative: string) => {
  if (relative === "" || relative.startsWith("/") || relative.includes("\\")) return false;
  return relative.split("/").every((part) => part !== "" && part !== "." && part !== "..");
};

export const sha256Hex = Effect.fn("BotBundle.sha256Hex")(function* (bytes: Uint8Array) {
  const crypto = yield* Digest.Digest;
  return Hex.encode(yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.orDie));
});

/**
 * Every regular file under `dir` but its bot.json, as one byte array. Links are left out: they
 * may point anywhere on this machine, and would point nowhere on the next.
 */
export const pack = Effect.fn("BotBundle.pack")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs
    .readDirectory(dir, { recursive: true })
    .pipe(Effect.mapError(io("The bot's folder could not be read.")));
  const files: Array<{ path: string; bytes: Uint8Array; executable: boolean }> = [];
  let total = 0;
  for (const entry of entries.toSorted()) {
    const relative = entry.split(path.sep).join("/");
    if (SKIPPED_ROOT_FILES.has(relative)) continue;
    const absolute = path.join(dir, entry);
    const isLink = yield* fs.readLink(absolute).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (isLink) continue;
    const info = yield* fs
      .stat(absolute)
      .pipe(Effect.mapError(io(`${relative} could not be read.`)));
    if (info.type !== "File") continue;
    total += Number(info.size);
    if (total > MAX_BOT_BUNDLE_BYTES) return yield* tooLarge;
    const bytes = yield* fs
      .readFile(absolute)
      .pipe(Effect.mapError(io(`${relative} could not be read.`)));
    files.push({ path: relative, bytes, executable: (info.mode & 0o111) !== 0 });
  }
  const header = new TextEncoder().encode(
    yield* encodeHeader({
      files: files.map(({ path: filePath, bytes, executable }) => ({
        path: filePath,
        size: bytes.byteLength,
        executable,
      })),
    }).pipe(Effect.orDie),
  );
  const contentBytes = files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  const bundleBytes = MAGIC.byteLength + HEADER_LENGTH_BYTES + header.byteLength + contentBytes;
  if (bundleBytes > MAX_BOT_BUNDLE_BYTES) return yield* tooLarge;
  const out = new Uint8Array(bundleBytes);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(MAGIC.byteLength, header.byteLength);
  let offset = MAGIC.byteLength + HEADER_LENGTH_BYTES;
  out.set(header, offset);
  offset += header.byteLength;
  for (const file of files) {
    out.set(file.bytes, offset);
    offset += file.bytes.byteLength;
  }
  return out;
});

/** Writes a bundle's files into `dir`, which must be new: nothing lands outside it. */
export const unpack = Effect.fn("BotBundle.unpack")(function* (bytes: Uint8Array, dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const headerStart = MAGIC.byteLength + HEADER_LENGTH_BYTES;
  if (bytes.byteLength < headerStart || !MAGIC.every((byte, index) => bytes[index] === byte)) {
    return yield* invalid("The upload is not a bot bundle.");
  }
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset).getUint32(MAGIC.byteLength);
  if (headerStart + headerLength > bytes.byteLength) {
    return yield* invalid("The bot bundle is cut short.");
  }
  const decoded = decodeHeader(
    new TextDecoder().decode(bytes.subarray(headerStart, headerStart + headerLength)),
  );
  if (decoded._tag === "Failure") return yield* invalid("The bot bundle's file list is not valid.");
  const { files } = decoded.value;
  let offset = headerStart + headerLength;
  if (offset + files.reduce((sum, file) => sum + file.size, 0) !== bytes.byteLength) {
    return yield* invalid("The bot bundle's sizes do not match its contents.");
  }
  for (const file of files) {
    if (!isSafeRelativePath(file.path) || SKIPPED_ROOT_FILES.has(file.path)) {
      return yield* invalid(`The bot bundle names a path it may not write: ${file.path}`);
    }
  }
  yield* fs
    .makeDirectory(dir, { recursive: true })
    .pipe(Effect.mapError(io("The bot's folder could not be created.")));
  for (const file of files) {
    const target = path.join(dir, ...file.path.split("/"));
    yield* fs
      .makeDirectory(path.dirname(target), { recursive: true })
      .pipe(Effect.mapError(io(`${file.path} could not be written.`)));
    yield* fs
      .writeFile(target, bytes.subarray(offset, offset + file.size), {
        mode: file.executable ? 0o755 : 0o644,
      })
      .pipe(Effect.mapError(io(`${file.path} could not be written.`)));
    offset += file.size;
  }
});
