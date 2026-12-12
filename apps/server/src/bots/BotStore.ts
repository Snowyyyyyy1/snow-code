// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect FileSystem.watch does not expose Node's recursive and non-persistent watch options.
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";
import {
  Bot,
  BOT_AVATAR_IMAGE_MAX_BYTES,
  BOT_AVATAR_IMAGE_MIME_TYPES,
  type BotCreateInput,
  BotError,
  type BotHomeElsewhere,
  BotId,
  botRunsHere,
  migrateBotAvatar,
  type BotUpdateInput,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  parseAttachmentUuid,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";

const BOT_FILE = "bot.json";
const BOT_SUBDIRECTORIES = ["memories", "skills", "workspace"] as const;
const MAX_BOT_FILE_BYTES = 1024 * 1024;
const BOT_WATCH_DEBOUNCE = Duration.millis(100);

const DEFAULT_AVATAR: Bot["avatar"] = { kind: "emoji", emoji: "🤖", color: "#6366f1" };
const DEFAULT_CAPABILITIES: Bot["capabilities"] = {
  skills: "inherit",
  mcp: "inherit",
  tools: "inherit",
  skillAllow: [],
  mcpAllow: [],
  toolAllow: [],
};

type BotAvatarImageMimeType = (typeof BOT_AVATAR_IMAGE_MIME_TYPES)[number];
const AVATAR_EXTENSION_BY_MIME_TYPE: Record<BotAvatarImageMimeType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};
const AVATAR_FILE_PATTERN =
  /^avatar-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(png|jpg|webp|gif)$/;
const isAvatarImageMimeType = (mimeType: string | null): mimeType is BotAvatarImageMimeType =>
  BOT_AVATAR_IMAGE_MIME_TYPES.some((allowed) => allowed === mimeType);
const avatarFileUuid = (assetId: string) => AVATAR_FILE_PATTERN.exec(assetId)?.[1];

export interface BotAvatarFile {
  readonly path: string;
  readonly mimeType: BotAvatarImageMimeType;
}

const decodeBotJsonExit = Schema.decodeUnknownExit(Schema.fromJsonString(Bot));
const encodeBotJson = Schema.encodeEffect(fromJsonStringPretty(Bot));
const isBotId = Schema.is(BotId);

const isRelevantWatchEvent = (filename: string | Buffer | null): boolean => {
  if (filename === null) return true;
  const normalized = filename.toString().replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalized.length === 0) return true;
  const parts = normalized.split("/");
  if (parts.length === 1) return isBotId(parts[0]!);
  if (parts.length === 2) return isBotId(parts[0]!) && parts[1] === BOT_FILE;
  return false;
};

const sameBotMap = (left: ReadonlyMap<BotId, Bot>, right: ReadonlyMap<BotId, Bot>): boolean => {
  if (left.size !== right.size) return false;
  for (const [id, bot] of left) {
    const other = right.get(id);
    if (other === undefined || !NodeUtil.isDeepStrictEqual(bot, other)) return false;
  }
  return true;
};

type BotReadResult =
  | { readonly kind: "ok"; readonly bot: Bot; readonly hadDeprecatedFields: boolean }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" };

const hasDeprecatedBotField = (raw: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Object.hasOwn(parsed, "workStyle")
    );
  } catch {
    return false;
  }
};

interface PublishedBots {
  readonly seq: number;
  readonly bots: ReadonlyArray<Bot>;
}

export class BotStore extends Context.Service<
  BotStore,
  {
    /** The bots this environment runs: a bot moved elsewhere is left out. */
    readonly list: Effect.Effect<ReadonlyArray<Bot>>;
    /** Every bot here, moved ones included, for the user's view of them. */
    readonly listAll: Effect.Effect<ReadonlyArray<Bot>>;
    readonly get: (id: BotId) => Effect.Effect<Bot, BotError>;
    /** Also creates the bot's memories, skills and workspace directories. */
    readonly create: (input: BotCreateInput) => Effect.Effect<Bot, BotError>;
    /** Making a bot primary clears `primary` on every other bot first. Refused once moved. */
    readonly update: (input: BotUpdateInput) => Effect.Effect<Bot, BotError>;
    /** Removes the bot's whole directory, memories and workspace included. Refused mid-move. */
    readonly delete: (id: BotId) => Effect.Effect<void, BotError>;
    /**
     * Runs a write to the bot's files while it runs here, refusing it once the bot moves. A move
     * takes the same lock to start, so no write that began before it can land after it.
     */
    readonly whileHome: <A, E, R>(
      id: BotId,
      write: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | BotError, R>;
    /** The move's own record of where the bot runs; `null` runs it here again. */
    readonly setHome: (id: BotId, home: BotHomeElsewhere | null) => Effect.Effect<Bot, BotError>;
    /** Saves a bot that arrived from another environment, over any copy already here. */
    readonly receive: (bot: Bot) => Effect.Effect<Bot, BotError>;
    /** The picture file, while `assetId` is the bot's current image avatar; otherwise none. */
    readonly avatarFile: (id: BotId, assetId: string) => Effect.Effect<BotAvatarFile | undefined>;
    /** Emits the current list, then the list after each change. */
    readonly streamChanges: Stream.Stream<ReadonlyArray<Bot>>;
  }
>()("t3/bots/BotStore") {}

const byCreation = (left: Bot, right: Bot) =>
  left.createdAt === right.createdAt
    ? left.id.localeCompare(right.id)
    : left.createdAt.localeCompare(right.createdAt);

const notFound = (botId: BotId) => new BotError({ message: `Bot ${botId} does not exist.`, botId });

const notHere = (bot: Bot) =>
  new BotError({
    message:
      bot.home?.state === "moving"
        ? `${bot.displayName} is moving to ${bot.home.label}. It takes no changes until the move ends.`
        : `${bot.displayName} runs on ${bot.home?.label ?? "another computer"} now. Change it there.`,
    botId: bot.id,
  });

const make = Effect.gen(function* () {
  const { botsDir, attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const botDir = (id: BotId) => path.join(botsDir, id);

  const readBot = Effect.fnUntraced(function* (entry: string): Effect.fn.Return<BotReadResult> {
    const filePath = path.join(botsDir, entry, BOT_FILE);
    const info = yield* fs.stat(filePath).pipe(Effect.option);
    if (info._tag === "None") {
      return { kind: "missing" };
    }
    if (info.value.type !== "File") {
      yield* Effect.logWarning("ignoring bot directory without a bot file", { path: filePath });
      return { kind: "invalid" };
    }
    if (Number(info.value.size) > MAX_BOT_FILE_BYTES) {
      yield* Effect.logWarning("ignoring oversized bot file", {
        path: filePath,
        limit: MAX_BOT_FILE_BYTES,
      });
      return { kind: "invalid" };
    }
    const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
    if (raw._tag === "None") {
      yield* Effect.logWarning("ignoring unreadable bot file", { path: filePath });
      return { kind: "invalid" };
    }
    const decoded = decodeBotJsonExit(raw.value);
    if (decoded._tag === "Failure") {
      yield* Effect.logWarning("ignoring invalid bot file", {
        path: filePath,
        detail: Cause.pretty(decoded.cause),
      });
      return { kind: "invalid" };
    }
    if (decoded.value.id !== entry) {
      yield* Effect.logWarning("ignoring bot file whose id does not match its directory", {
        path: filePath,
      });
      return { kind: "invalid" };
    }
    return {
      kind: "ok",
      bot: { ...decoded.value, avatar: migrateBotAvatar(decoded.value.avatar) },
      hadDeprecatedFields: hasDeprecatedBotField(raw.value),
    };
  });

  const writeBotFile = Effect.fnUntraced(function* (bot: Bot) {
    const contents = yield* encodeBotJson(bot).pipe(
      Effect.mapError(
        (cause) => new BotError({ message: "The bot is not valid.", botId: bot.id, cause }),
      ),
    );
    yield* writeFileStringAtomically({
      filePath: path.join(botDir(bot.id), BOT_FILE),
      contents: `${contents}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new BotError({ message: "The bot could not be saved.", botId: bot.id, cause }),
      ),
    );
  });

  const rewriteNormalizedBot = (bot: Bot) =>
    writeBotFile(bot).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("could not strip deprecated fields from bot file", {
          botId: bot.id,
          cause,
        }),
      ),
    );

  yield* fs.makeDirectory(botsDir, { recursive: true }).pipe(Effect.ignoreCause({ log: true }));
  const entries = yield* fs
    .readDirectory(botsDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const loaded = new Map<BotId, Bot>();
  for (const entry of entries.toSorted()) {
    if (!isBotId(entry)) continue;
    const result = yield* readBot(entry);
    if (result.kind === "ok") {
      if (result.hadDeprecatedFields) {
        yield* rewriteNormalizedBot(result.bot);
      }
      loaded.set(result.bot.id, result.bot);
    } else if (result.kind === "missing") {
      yield* Effect.logWarning("ignoring bot directory without a bot file", {
        path: path.join(botsDir, entry, BOT_FILE),
      });
    }
  }

  const cache = yield* Ref.make<ReadonlyMap<BotId, Bot>>(loaded);
  const published = yield* Ref.make<PublishedBots>({
    seq: 0,
    bots: [...loaded.values()].toSorted(byCreation),
  });
  // Sequence numbers let subscribers drop queued snapshots older than their first one.
  const changes = yield* PubSub.sliding<PublishedBots>(1);
  // One mutation at a time: each reads the cache another may be about to replace.
  const writeLock = yield* Semaphore.make(1);

  const publish = Effect.gen(function* () {
    const bots = [...(yield* Ref.get(cache)).values()].toSorted(byCreation);
    const next = yield* Ref.updateAndGet(published, (previous) => ({
      seq: previous.seq + 1,
      bots,
    }));
    yield* PubSub.publish(changes, next);
  });

  const reloadFromDisk = writeLock.withPermits(1)(
    Effect.gen(function* () {
      const dirEntries = yield* fs.readDirectory(botsDir).pipe(Effect.option);
      if (dirEntries._tag === "None") {
        yield* Effect.logWarning("could not read bots directory during reload", { path: botsDir });
        return;
      }
      const current = yield* Ref.get(cache);
      const next = new Map<BotId, Bot>();
      for (const entry of dirEntries.value.toSorted()) {
        if (!isBotId(entry)) continue;
        const result = yield* readBot(entry);
        if (result.kind === "ok") {
          if (result.hadDeprecatedFields) {
            yield* rewriteNormalizedBot(result.bot);
          }
          next.set(result.bot.id, result.bot);
        } else if (result.kind === "invalid") {
          // Keep the last valid bot on partial or malformed writes so an in-progress save never drops it.
          const existing = current.get(entry);
          if (existing !== undefined) next.set(entry, existing);
        }
      }
      if (sameBotMap(current, next)) return;
      yield* Ref.set(cache, next);
      yield* publish;
    }),
  );

  const watchBotsDirectory = Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync((): NodeFS.FSWatcher | null => {
        try {
          const watcher = NodeFS.watch(
            botsDir,
            { recursive: true, persistent: false },
            (_event, filename) => {
              if (isRelevantWatchEvent(filename)) {
                Queue.offerUnsafe(queue, undefined);
              }
            },
          );
          watcher.on("error", () => {
            watcher.close();
            Queue.endUnsafe(queue);
          });
          return watcher;
        } catch {
          Queue.endUnsafe(queue);
          return null;
        }
      }),
      (watcher) => Effect.sync(() => watcher?.close()),
    ),
  );

  yield* watchBotsDirectory.pipe(
    Stream.debounce(BOT_WATCH_DEBOUNCE),
    Stream.runForEach(() => reloadFromDisk.pipe(Effect.ignoreCause({ log: true }))),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  /** Writes the file first, so the cache never holds a bot the disk does not. */
  const persist = Effect.fnUntraced(function* (bot: Bot) {
    yield* writeBotFile(bot);
    yield* Ref.update(cache, (current) => new Map(current).set(bot.id, bot));
  });

  /** Clears the others before the caller saves `keep`, so a failure never leaves two primaries. */
  const clearOtherPrimaries = Effect.fnUntraced(function* (keep: BotId, updatedAt: string) {
    for (const other of (yield* Ref.get(cache)).values()) {
      if (other.id === keep || !other.primary) continue;
      yield* persist({ ...other, primary: false, updatedAt });
    }
  });

  const requireBot = Effect.fnUntraced(function* (id: BotId) {
    const bot = (yield* Ref.get(cache)).get(id);
    if (bot === undefined) return yield* notFound(id);
    return bot;
  });

  const now = Effect.map(DateTime.now, DateTime.formatIso);

  /**
   * Copies a pending upload into the bot's directory under the upload's own uuid, so a retry that
   * names the same upload finds the picture already in place. The upload itself stays for the
   * caller to discard once the whole operation succeeds.
   */
  const storeAvatar = Effect.fnUntraced(function* (
    botId: BotId,
    current: Bot["avatar"] | undefined,
    avatar: Bot["avatar"],
  ) {
    if (avatar.kind !== "image") return migrateBotAvatar(avatar);
    if (current?.kind === "image" && current.assetId === avatar.assetId) return current;
    const uuid =
      parseThreadSegmentFromAttachmentId(avatar.assetId) === PENDING_ATTACHMENT_THREAD_SEGMENT
        ? parseAttachmentUuid(avatar.assetId)
        : null;
    if (uuid === null) {
      return yield* new BotError({ message: "The bot picture must be a new upload.", botId });
    }
    if (current?.kind === "image" && avatarFileUuid(current.assetId) === uuid) return current;
    const uploadPath = resolveAttachmentPathById({
      attachmentsDir,
      attachmentId: avatar.assetId,
    });
    const tooLarge = new BotError({
      message: `The bot picture must be ${BOT_AVATAR_IMAGE_MAX_BYTES / 1024 / 1024} MiB or smaller.`,
      botId,
    });
    const notFoundMessage = "The bot picture upload was not found. Upload it again.";
    const unreadable = (cause: unknown) => new BotError({ message: notFoundMessage, botId, cause });
    if (uploadPath === null) return yield* new BotError({ message: notFoundMessage, botId });
    const info = yield* fs.stat(uploadPath).pipe(Effect.mapError(unreadable));
    if (Number(info.size) > BOT_AVATAR_IMAGE_MAX_BYTES) return yield* tooLarge;
    const bytes = yield* fs.readFile(uploadPath).pipe(Effect.mapError(unreadable));
    if (bytes.byteLength > BOT_AVATAR_IMAGE_MAX_BYTES) return yield* tooLarge;
    const mimeType = imageMimeTypeFromBytes(bytes);
    if (!isAvatarImageMimeType(mimeType)) {
      return yield* new BotError({
        message: "The bot picture must be a PNG, JPEG, WebP or GIF image.",
        botId,
      });
    }
    const assetId = `avatar-${uuid}.${AVATAR_EXTENSION_BY_MIME_TYPE[mimeType]}`;
    yield* fs
      .writeFile(path.join(botDir(botId), assetId), bytes)
      .pipe(
        Effect.mapError(
          (cause) => new BotError({ message: "The bot picture could not be saved.", botId, cause }),
        ),
      );
    return { kind: "image", assetId } satisfies Bot["avatar"];
  });

  const sameAvatarFile = (left: Bot["avatar"], right: Bot["avatar"]) =>
    left.kind === "image" && right.kind === "image" && left.assetId === right.assetId;

  const removeAvatarFile = (botId: BotId, avatar: Bot["avatar"]) =>
    avatar.kind === "image" && avatarFileUuid(avatar.assetId) !== undefined
      ? fs
          .remove(path.join(botDir(botId), avatar.assetId), { force: true })
          .pipe(Effect.ignoreCause({ log: true }))
      : Effect.void;

  const get: BotStore["Service"]["get"] = Effect.fn("BotStore.get")(function* (id) {
    return yield* requireBot(id);
  });

  const create: BotStore["Service"]["create"] = Effect.fn("BotStore.create")(function* (input) {
    const uuid = yield* random.uuidV7();
    const timestamp = yield* now;
    const draft: Bot = {
      id: BotId.make(uuid),
      displayName: input.displayName,
      avatar: DEFAULT_AVATAR,
      persona: input.persona ?? "",
      rules: input.rules ?? "",
      modelChain: input.modelChain ?? [],
      primary: input.primary ?? false,
      private: input.private ?? false,
      mainThreadId: null,
      capabilities: input.capabilities ?? DEFAULT_CAPABILITIES,
      toolPermissions: input.toolPermissions ?? {},
      ...(input.channels === undefined ? {} : { channels: input.channels }),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const directory = botDir(draft.id);
    return yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        yield* Effect.forEach(BOT_SUBDIRECTORIES, (name) =>
          fs.makeDirectory(path.join(directory, name), { recursive: true }),
        ).pipe(
          Effect.mapError(
            (cause) => new BotError({ message: "The bot directory could not be created.", cause }),
          ),
        );
        const bot: Bot =
          input.avatar === undefined
            ? draft
            : { ...draft, avatar: yield* storeAvatar(draft.id, undefined, input.avatar) };
        if (bot.primary) yield* clearOtherPrimaries(bot.id, timestamp);
        yield* persist(bot);
        return bot;
      }).pipe(
        Effect.tapError(() =>
          fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
        ),
        Effect.ensuring(publish),
      ),
    );
  });

  const update: BotStore["Service"]["update"] = Effect.fn("BotStore.update")(function* (input) {
    const { id, ...patch } = input;
    return yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* requireBot(id);
        if (!botRunsHere(current)) return yield* notHere(current);
        const timestamp = yield* now;
        const avatar =
          patch.avatar === undefined
            ? current.avatar
            : yield* storeAvatar(id, current.avatar, patch.avatar);
        const next: Bot = { ...current, ...patch, avatar, updatedAt: timestamp };
        const keepsAvatarFile = sameAvatarFile(current.avatar, avatar);
        yield* Effect.gen(function* () {
          if (next.primary) yield* clearOtherPrimaries(id, timestamp);
          yield* persist(next);
        }).pipe(
          Effect.tapError(() => (keepsAvatarFile ? Effect.void : removeAvatarFile(id, avatar))),
        );
        if (!keepsAvatarFile) yield* removeAvatarFile(id, current.avatar);
        return next;
      }).pipe(Effect.ensuring(publish)),
    );
  });

  const deleteBot: BotStore["Service"]["delete"] = Effect.fn("BotStore.delete")(function* (id) {
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* requireBot(id);
        if (current.home?.state === "moving") return yield* notHere(current);
        yield* fs
          .remove(botDir(id), { recursive: true })
          .pipe(
            Effect.mapError(
              (cause) =>
                new BotError({ message: "The bot could not be deleted.", botId: id, cause }),
            ),
          );
        yield* Ref.update(cache, (current) => {
          const next = new Map(current);
          next.delete(id);
          return next;
        });
        yield* publish;
      }),
    );
  });

  const whileHome: BotStore["Service"]["whileHome"] = (id, write) =>
    writeLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* requireBot(id);
        if (!botRunsHere(current)) return yield* notHere(current);
        return yield* write;
      }),
    );

  const setHome: BotStore["Service"]["setHome"] = Effect.fn("BotStore.setHome")(
    function* (id, home) {
      return yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          const { home: _previous, ...current } = yield* requireBot(id);
          const next: Bot = {
            ...current,
            ...(home === null ? {} : { home }),
            updatedAt: yield* now,
          };
          yield* persist(next);
          return next;
        }).pipe(Effect.ensuring(publish)),
      );
    },
  );

  const receive: BotStore["Service"]["receive"] = Effect.fn("BotStore.receive")(function* (bot) {
    return yield* writeLock.withPermits(1)(
      persist(bot).pipe(Effect.as(bot), Effect.ensuring(publish)),
    );
  });

  const avatarFile: BotStore["Service"]["avatarFile"] = Effect.fn("BotStore.avatarFile")(
    function* (id, assetId) {
      const avatar = (yield* Ref.get(cache)).get(id)?.avatar;
      if (avatar?.kind !== "image" || avatar.assetId !== assetId) return undefined;
      const extension = AVATAR_FILE_PATTERN.exec(assetId)?.[2];
      const mimeType = BOT_AVATAR_IMAGE_MIME_TYPES.find(
        (candidate) => AVATAR_EXTENSION_BY_MIME_TYPE[candidate] === extension,
      );
      return mimeType === undefined
        ? undefined
        : { path: path.join(botDir(id), assetId), mimeType };
    },
  );

  return {
    list: Effect.map(Ref.get(published), (state) => state.bots.filter(botRunsHere)),
    listAll: Effect.map(Ref.get(published), (state) => state.bots),
    get,
    create,
    update,
    delete: deleteBot,
    whileHome,
    setHome,
    receive,
    avatarFile,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* Ref.get(published);
          return Stream.concat(
            Stream.make(snapshot.bots),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((update) => update.seq > snapshot.seq),
              Stream.map((update) => update.bots),
            ),
          );
        }),
      );
    },
  } satisfies BotStore["Service"];
});

export const layer = Layer.effect(BotStore, make);
