import { Bot, type BotCreateInput, BotError, BotId, type BotUpdateInput } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";

const BOT_FILE = "bot.json";
const BOT_SUBDIRECTORIES = ["memories", "skills", "workspace"] as const;
const MAX_BOT_FILE_BYTES = 1024 * 1024;

const DEFAULT_AVATAR: Bot["avatar"] = { kind: "emoji", emoji: "🤖", color: "#6366f1" };
const DEFAULT_CAPABILITIES: Bot["capabilities"] = {
  skills: "inherit",
  mcp: "inherit",
  tools: "inherit",
  skillAllow: [],
  mcpAllow: [],
  toolAllow: [],
};

const decodeBotJsonExit = Schema.decodeUnknownExit(Schema.fromJsonString(Bot));
const encodeBotJson = Schema.encodeEffect(fromJsonStringPretty(Bot));
const isBotId = Schema.is(BotId);

interface PublishedBots {
  readonly seq: number;
  readonly bots: ReadonlyArray<Bot>;
}

export class BotStore extends Context.Service<
  BotStore,
  {
    readonly list: Effect.Effect<ReadonlyArray<Bot>>;
    readonly get: (id: BotId) => Effect.Effect<Bot, BotError>;
    /** Also creates the bot's memories, skills and workspace directories. */
    readonly create: (input: BotCreateInput) => Effect.Effect<Bot, BotError>;
    /** Making a bot primary clears `primary` on every other bot first. */
    readonly update: (input: BotUpdateInput) => Effect.Effect<Bot, BotError>;
    /** Removes the bot's whole directory, memories and workspace included. */
    readonly delete: (id: BotId) => Effect.Effect<void, BotError>;
    /** Emits the current list, then the list after each change. */
    readonly streamChanges: Stream.Stream<ReadonlyArray<Bot>>;
  }
>()("t3/bots/BotStore") {}

const byCreation = (left: Bot, right: Bot) =>
  left.createdAt === right.createdAt
    ? left.id.localeCompare(right.id)
    : left.createdAt.localeCompare(right.createdAt);

const notFound = (botId: BotId) => new BotError({ message: `Bot ${botId} does not exist.`, botId });

const make = Effect.gen(function* () {
  const { botsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const botDir = (id: BotId) => path.join(botsDir, id);

  const readBot = Effect.fnUntraced(function* (entry: string) {
    const filePath = path.join(botsDir, entry, BOT_FILE);
    const info = yield* fs.stat(filePath).pipe(Effect.option);
    if (info._tag === "None" || info.value.type !== "File") {
      yield* Effect.logWarning("ignoring bot directory without a bot file", { path: filePath });
      return undefined;
    }
    if (Number(info.value.size) > MAX_BOT_FILE_BYTES) {
      yield* Effect.logWarning("ignoring oversized bot file", {
        path: filePath,
        limit: MAX_BOT_FILE_BYTES,
      });
      return undefined;
    }
    const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
    if (raw._tag === "None") {
      yield* Effect.logWarning("ignoring unreadable bot file", { path: filePath });
      return undefined;
    }
    const decoded = decodeBotJsonExit(raw.value);
    if (decoded._tag === "Failure") {
      yield* Effect.logWarning("ignoring invalid bot file", {
        path: filePath,
        detail: Cause.pretty(decoded.cause),
      });
      return undefined;
    }
    if (decoded.value.id !== entry) {
      yield* Effect.logWarning("ignoring bot file whose id does not match its directory", {
        path: filePath,
      });
      return undefined;
    }
    return decoded.value;
  });

  yield* fs.makeDirectory(botsDir, { recursive: true }).pipe(Effect.ignoreCause({ log: true }));
  const entries = yield* fs
    .readDirectory(botsDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const loaded = new Map<BotId, Bot>();
  for (const entry of entries.toSorted()) {
    if (!isBotId(entry)) continue;
    const bot = yield* readBot(entry);
    if (bot !== undefined) loaded.set(bot.id, bot);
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

  /** Writes the file first, so the cache never holds a bot the disk does not. */
  const persist = Effect.fnUntraced(function* (bot: Bot) {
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

  const get: BotStore["Service"]["get"] = Effect.fn("BotStore.get")(function* (id) {
    return yield* requireBot(id);
  });

  const create: BotStore["Service"]["create"] = Effect.fn("BotStore.create")(function* (input) {
    const uuid = yield* random.uuidV7();
    const timestamp = yield* now;
    const bot: Bot = {
      id: BotId.make(uuid),
      displayName: input.displayName,
      avatar: input.avatar ?? DEFAULT_AVATAR,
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
    const directory = botDir(bot.id);
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        yield* Effect.forEach(BOT_SUBDIRECTORIES, (name) =>
          fs.makeDirectory(path.join(directory, name), { recursive: true }),
        ).pipe(
          Effect.mapError(
            (cause) => new BotError({ message: "The bot directory could not be created.", cause }),
          ),
        );
        if (bot.primary) yield* clearOtherPrimaries(bot.id, timestamp);
        yield* persist(bot);
      }).pipe(
        Effect.tapError(() =>
          fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
        ),
        Effect.ensuring(publish),
      ),
    );
    return bot;
  });

  const update: BotStore["Service"]["update"] = Effect.fn("BotStore.update")(function* (input) {
    const { id, ...patch } = input;
    return yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* requireBot(id);
        const timestamp = yield* now;
        const next: Bot = { ...current, ...patch, updatedAt: timestamp };
        if (next.primary) yield* clearOtherPrimaries(id, timestamp);
        yield* persist(next);
        return next;
      }).pipe(Effect.ensuring(publish)),
    );
  });

  const deleteBot: BotStore["Service"]["delete"] = Effect.fn("BotStore.delete")(function* (id) {
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        yield* requireBot(id);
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

  return {
    list: Effect.map(Ref.get(published), (state) => state.bots),
    get,
    create,
    update,
    delete: deleteBot,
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
