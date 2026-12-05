import { BotError, BotGroup, BotGroupId, type ThreadId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

// BotStore reads only directories named by a bot id, so this one never looks like a bot.
const GROUPS_DIRECTORY = "groups";
const MAX_GROUP_FILE_BYTES = 64 * 1024;

const decodeGroupJsonExit = Schema.decodeUnknownExit(Schema.fromJsonString(BotGroup));
const encodeGroupJson = Schema.encodeEffect(fromJsonStringPretty(BotGroup));
const isBotGroupId = Schema.is(BotGroupId);
const isGroupFile = (entry: string) =>
  entry.endsWith(".json") && isBotGroupId(entry.slice(0, -".json".length));

export class BotGroupStore extends Context.Service<
  BotGroupStore,
  {
    readonly list: Effect.Effect<ReadonlyArray<BotGroup>>;
    readonly get: (id: BotGroupId) => Effect.Effect<BotGroup, BotError>;
    /** The group whose chat runs in this thread, or null. Reads memory only. */
    readonly forThread: (threadId: ThreadId) => Effect.Effect<BotGroup | null>;
    /** Saves a new group. */
    readonly create: (group: BotGroup) => Effect.Effect<BotGroup, BotError>;
    /** Saves what `change` makes of the stored group, one change at a time. */
    readonly update: (
      id: BotGroupId,
      change: (group: BotGroup) => Effect.Effect<BotGroup, BotError>,
    ) => Effect.Effect<BotGroup, BotError>;
    readonly delete: (id: BotGroupId) => Effect.Effect<void, BotError>;
  }
>()("t3/bots/BotGroupStore") {}

const byCreation = (left: BotGroup, right: BotGroup) =>
  left.createdAt === right.createdAt
    ? left.id.localeCompare(right.id)
    : left.createdAt.localeCompare(right.createdAt);

const notFound = (id: BotGroupId) => new BotError({ message: `Bot group ${id} does not exist.` });

const make = Effect.gen(function* () {
  const { botsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(botsDir, GROUPS_DIRECTORY);
  const fileOf = (id: BotGroupId) => path.join(directory, `${id}.json`);

  const readGroup = Effect.fnUntraced(function* (entry: string) {
    const filePath = path.join(directory, entry);
    const info = yield* fs.stat(filePath).pipe(Effect.option);
    if (info._tag === "None" || info.value.type !== "File") return undefined;
    if (Number(info.value.size) > MAX_GROUP_FILE_BYTES) {
      yield* Effect.logWarning("ignoring oversized bot group file", { path: filePath });
      return undefined;
    }
    const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
    if (raw._tag === "None") return undefined;
    const decoded = decodeGroupJsonExit(raw.value);
    if (decoded._tag === "Failure") {
      yield* Effect.logWarning("ignoring invalid bot group file", {
        path: filePath,
        detail: Cause.pretty(decoded.cause),
      });
      return undefined;
    }
    if (`${decoded.value.id}.json` !== entry) {
      yield* Effect.logWarning("ignoring bot group file whose id does not match its name", {
        path: filePath,
      });
      return undefined;
    }
    return decoded.value;
  });

  yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.ignoreCause({ log: true }));
  const entries = yield* fs
    .readDirectory(directory)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const loaded = new Map<BotGroupId, BotGroup>();
  for (const entry of entries.filter(isGroupFile).toSorted()) {
    const group = yield* readGroup(entry);
    if (group !== undefined) loaded.set(group.id, group);
  }
  const cache = yield* Ref.make<ReadonlyMap<BotGroupId, BotGroup>>(loaded);
  const writeLock = yield* Semaphore.make(1);

  /** Writes the file first, so the cache never holds a group the disk does not. */
  const persist = Effect.fnUntraced(function* (group: BotGroup) {
    const contents = yield* encodeGroupJson(group).pipe(
      Effect.mapError((cause) => new BotError({ message: "The bot group is not valid.", cause })),
    );
    yield* writeFileStringAtomically({
      filePath: fileOf(group.id),
      contents: `${contents}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new BotError({ message: "The bot group could not be saved.", cause }),
      ),
    );
    yield* Ref.update(cache, (current) => new Map(current).set(group.id, group));
    return group;
  });

  const requireGroup = Effect.fnUntraced(function* (id: BotGroupId) {
    const group = (yield* Ref.get(cache)).get(id);
    if (group === undefined) return yield* notFound(id);
    return group;
  });

  return {
    list: Effect.map(Ref.get(cache), (groups) => [...groups.values()].toSorted(byCreation)),
    get: (id) => requireGroup(id),
    forThread: (threadId) =>
      Effect.map(
        Ref.get(cache),
        (groups) => [...groups.values()].find((group) => group.threadId === threadId) ?? null,
      ),
    create: (group) => writeLock.withPermits(1)(persist(group)),
    update: (id, change) =>
      writeLock.withPermits(1)(
        requireGroup(id).pipe(Effect.flatMap(change), Effect.flatMap(persist)),
      ),
    delete: (id) =>
      writeLock.withPermits(1)(
        Effect.gen(function* () {
          yield* requireGroup(id);
          yield* fs
            .remove(fileOf(id))
            .pipe(
              Effect.mapError(
                (cause) => new BotError({ message: "The bot group could not be deleted.", cause }),
              ),
            );
          yield* Ref.update(cache, (current) => {
            const next = new Map(current);
            next.delete(id);
            return next;
          });
        }),
      ),
  } satisfies BotGroupStore["Service"];
});

export const layer = Layer.effect(BotGroupStore, make);
