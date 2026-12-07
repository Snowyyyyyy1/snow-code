import {
  BOT_MEMORY_BODY_MAX_LENGTH,
  BOT_MEMORY_TYPES,
  BotError,
  type BotId,
  BotMemoryEntry,
  type BotMemoryKey,
  BotMemorySlug,
  BotMemorySource,
  type BotMemoryType,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as BotStore from "./BotStore.ts";

export const MAX_MEMORY_ENTRIES_PER_BOT = 100;
/** The index goes into every turn's identity text, so it stays small. */
export const MAX_MEMORY_INDEX_BYTES = 8 * 1024;
const MAX_ENTRY_FILE_BYTES = 64 * 1024;
const MAX_SEARCH_MATCHES = 20;
const SNIPPET_CONTEXT_CHARS = 80;

const MEMORIES_DIR = "memories";
const INDEX_FILE = "MEMORY.md";
const ENTRY_FILE = new RegExp(`^(${BOT_MEMORY_TYPES.join("|")})_(.+)\\.md$`);
const FRONTMATTER = /^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/;

const decodeEntry = Schema.decodeUnknownOption(BotMemoryEntry);
const isEntry = Schema.is(BotMemoryEntry);
const isSlug = Schema.is(BotMemorySlug);
const isSource = Schema.is(BotMemorySource);

export interface BotMemoryMatch extends BotMemoryKey {
  readonly name: string;
  readonly description: string;
  /** The body around the first match, or its start when only the name or description matched. */
  readonly snippet: string;
}

export class BotMemoryStore extends Context.Service<
  BotMemoryStore,
  {
    /** Ordered by type, then slug, as the index lists them. */
    readonly list: (botId: BotId) => Effect.Effect<ReadonlyArray<BotMemoryEntry>, BotError>;
    readonly read: (botId: BotId, key: BotMemoryKey) => Effect.Effect<BotMemoryEntry, BotError>;
    /**
     * Creates the entry or replaces the one with its type and slug, then rewrites the index.
     * With `createOnly`, an existing entry fails the write instead. The saved entry's
     * `updatedAt` is now and its `source` is `options.source`, whatever `entry` holds.
     */
    readonly write: (
      botId: BotId,
      entry: BotMemoryEntry,
      options?: { readonly createOnly?: boolean; readonly source?: BotMemorySource },
    ) => Effect.Effect<{ readonly entry: BotMemoryEntry; readonly created: boolean }, BotError>;
    readonly delete: (botId: BotId, key: BotMemoryKey) => Effect.Effect<void, BotError>;
    /** Case-insensitive substring match over name, description and body. */
    readonly search: (
      botId: BotId,
      query: string,
    ) => Effect.Effect<ReadonlyArray<BotMemoryMatch>, BotError>;
    /**
     * The index for the bot's identity, one line per entry, built from the entry files; empty
     * without memories. Rewrites `MEMORY.md` when it no longer matches them.
     */
    readonly memoryIndex: (botId: BotId) => Effect.Effect<string>;
  }
>()("t3/bots/BotMemoryStore") {}

const typeOrder = (type: BotMemoryType) => BOT_MEMORY_TYPES.indexOf(type);

const byIndexOrder = (left: BotMemoryKey, right: BotMemoryKey) =>
  typeOrder(left.type) - typeOrder(right.type) || left.slug.localeCompare(right.slug);

const keyLabel = (key: BotMemoryKey) => `${key.type}/${key.slug}`;

const sameKey = (left: BotMemoryKey, right: BotMemoryKey) =>
  left.type === right.type && left.slug === right.slug;

// The index sits inside the identity's `<memory_index>` tag, so a bot-written line must not open or close one.
const indexText = (text: string) => text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const renderIndex = (entries: ReadonlyArray<BotMemoryEntry>): string =>
  entries
    .toSorted(byIndexOrder)
    .map(
      (entry) =>
        `- [${keyLabel(entry)}] ${indexText(entry.name)}: ${indexText(entry.description)}\n`,
    )
    .join("");

// Values are JSON, which YAML reads too, so a name may hold any character.
const renderEntryFile = (entry: BotMemoryEntry) =>
  [
    "---",
    `name: ${JSON.stringify(entry.name)}`,
    `description: ${JSON.stringify(entry.description)}`,
    `type: ${entry.type}`,
    ...(entry.pinned === true ? ["pinned: true"] : []),
    ...(entry.updatedAt === undefined ? [] : [`updatedAt: ${JSON.stringify(entry.updatedAt)}`]),
    ...(entry.source === undefined ? [] : [`source: ${JSON.stringify(entry.source)}`]),
    "---",
    "",
    `${entry.body}\n`,
  ].join("\n");

const parseFrontmatterValue = (raw: string): unknown => {
  const value = raw.trim();
  if (!value.startsWith('"') && !value.startsWith("{")) return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

/** `modifiedAt` stands in for `updatedAt` in files written before it was recorded. */
const parseEntryFile = (
  key: BotMemoryKey,
  text: string,
  modifiedAt: string | undefined,
): BotMemoryEntry | undefined => {
  const match = FRONTMATTER.exec(text.replaceAll("\r\n", "\n"));
  if (match === null) return undefined;
  const fields = new Map<string, unknown>();
  for (const line of match[1]!.split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0)
      fields.set(line.slice(0, colon).trim(), parseFrontmatterValue(line.slice(colon + 1)));
  }
  if (fields.get("type") !== key.type) return undefined;
  const body = match[2]!.endsWith("\n") ? match[2]!.slice(0, -1) : match[2]!;
  const entry = Option.getOrUndefined(
    decodeEntry({ ...key, name: fields.get("name"), description: fields.get("description"), body }),
  );
  if (entry === undefined) return undefined;
  const updatedAt = fields.get("updatedAt");
  const source = fields.get("source");
  const pinned = fields.get("pinned");
  const recordedAt =
    typeof updatedAt === "string" && !Number.isNaN(Date.parse(updatedAt)) ? updatedAt : modifiedAt;
  return {
    ...entry,
    ...(pinned === true || pinned === "true" ? { pinned: true } : {}),
    ...(recordedAt === undefined ? {} : { updatedAt: recordedAt }),
    ...(isSource(source) ? { source } : {}),
  };
};

const snippetOf = (body: string, at: number) => {
  if (at < 0) return body.slice(0, SNIPPET_CONTEXT_CHARS * 2);
  const start = Math.max(0, at - SNIPPET_CONTEXT_CHARS);
  return `${start > 0 ? "…" : ""}${body.slice(start, at + SNIPPET_CONTEXT_CHARS)}${
    at + SNIPPET_CONTEXT_CHARS < body.length ? "…" : ""
  }`;
};

const make = Effect.gen(function* () {
  const { botsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bots = yield* BotStore.BotStore;
  // Each write checks caps against the entries another write may be changing.
  const writeLock = yield* Semaphore.make(1);

  const memoriesDir = (botId: BotId) => path.join(botsDir, botId, MEMORIES_DIR);
  const entryPath = (botId: BotId, key: BotMemoryKey) =>
    path.join(memoriesDir(botId), `${key.type}_${key.slug}.md`);

  const failure = (botId: BotId, message: string, cause?: unknown) =>
    new BotError({ message, botId, ...(cause === undefined ? {} : { cause }) });

  const requireSlug = (botId: BotId, key: BotMemoryKey) =>
    isSlug(key.slug)
      ? Effect.void
      : Effect.fail(
          failure(
            botId,
            "A memory slug is 1-64 lowercase letters, digits, '-' or '_', starting with a letter or digit.",
          ),
        );

  const readEntryFile = Effect.fnUntraced(function* (filePath: string, key: BotMemoryKey) {
    const info = yield* fs.stat(filePath).pipe(Effect.option);
    if (info._tag === "None" || info.value.type !== "File") return undefined;
    if (Number(info.value.size) > MAX_ENTRY_FILE_BYTES) {
      yield* Effect.logWarning("ignoring oversized bot memory", { path: filePath });
      return undefined;
    }
    const text = yield* fs.readFileString(filePath).pipe(Effect.option);
    const modifiedAt = Option.getOrUndefined(info.value.mtime)?.toISOString();
    const entry = text._tag === "Some" ? parseEntryFile(key, text.value, modifiedAt) : undefined;
    if (entry === undefined)
      yield* Effect.logWarning("ignoring invalid bot memory", { path: filePath });
    return entry;
  });

  const listEntries = Effect.fnUntraced(function* (botId: BotId) {
    const directory = memoriesDir(botId);
    const names = yield* fs.readDirectory(directory).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([] as ReadonlyArray<string>),
      ),
      Effect.mapError((cause) => failure(botId, "The bot's memories could not be read.", cause)),
    );
    const entries: Array<BotMemoryEntry> = [];
    for (const name of names) {
      const match = ENTRY_FILE.exec(name);
      if (match === null || !isSlug(match[2]!)) continue;
      const key = { type: match[1] as BotMemoryType, slug: match[2]! };
      const entry = yield* readEntryFile(path.join(directory, name), key);
      if (entry !== undefined) entries.push(entry);
    }
    return entries.toSorted(byIndexOrder);
  });

  const writeFile = (botId: BotId, filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => failure(botId, "The memory could not be saved.", cause)),
    );

  const indexPath = (botId: BotId) => path.join(memoriesDir(botId), INDEX_FILE);

  // The entry files are the record and `MEMORY.md` mirrors them, so a failed rewrite only lasts
  // until the next read or write puts it back.
  const syncIndexFile = Effect.fn("BotMemoryStore.syncIndexFile")(
    function* (botId: BotId, index: string) {
      const onDisk = yield* fs.readFileString(indexPath(botId)).pipe(Effect.option);
      if (Option.getOrElse(onDisk, () => "") === index) return;
      yield* writeFile(botId, indexPath(botId), index);
    },
    (effect, botId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("could not rewrite bot memory index", {
            path: indexPath(botId),
            cause,
          }),
        ),
      ),
  );

  const indexWithinCap = (botId: BotId, index: string) =>
    Buffer.byteLength(index, "utf8") <= MAX_MEMORY_INDEX_BYTES
      ? Effect.void
      : Effect.fail(
          failure(
            botId,
            `The memory index would exceed ${MAX_MEMORY_INDEX_BYTES} bytes. Shorten descriptions or delete memories first.`,
          ),
        );

  const list: BotMemoryStore["Service"]["list"] = Effect.fn("BotMemoryStore.list")(
    function* (botId) {
      return yield* listEntries(botId);
    },
  );

  const read: BotMemoryStore["Service"]["read"] = Effect.fn("BotMemoryStore.read")(
    function* (botId, key) {
      yield* requireSlug(botId, key);
      const entry = yield* readEntryFile(entryPath(botId, key), key);
      if (entry === undefined)
        return yield* failure(botId, `Memory ${keyLabel(key)} does not exist.`);
      return entry;
    },
  );

  const write: BotMemoryStore["Service"]["write"] = Effect.fn("BotMemoryStore.write")(
    function* (botId, entry, options) {
      yield* requireSlug(botId, entry);
      if (!isEntry(entry)) {
        return yield* failure(
          botId,
          `A memory's name and description are one line each, and its body is at most ${BOT_MEMORY_BODY_MAX_LENGTH} characters.`,
        );
      }
      return yield* writeLock.withPermits(1)(
        bots.whileHome(
          botId,
          Effect.gen(function* () {
            const current = yield* listEntries(botId);
            const created = !current.some((existing) => sameKey(existing, entry));
            if (!created && options?.createOnly === true)
              return yield* failure(botId, `Memory ${keyLabel(entry)} already exists.`);
            if (created && current.length >= MAX_MEMORY_ENTRIES_PER_BOT) {
              return yield* failure(
                botId,
                `The bot already has ${MAX_MEMORY_ENTRIES_PER_BOT} memories. Delete or merge some first.`,
              );
            }
            const index = renderIndex([
              ...current.filter((existing) => !sameKey(existing, entry)),
              entry,
            ]);
            yield* indexWithinCap(botId, index);
            const { updatedAt: _updatedAt, source: _source, pinned, ...fields } = entry;
            const saved: BotMemoryEntry = {
              ...fields,
              ...(pinned === true ? { pinned: true } : {}),
              updatedAt: DateTime.formatIso(yield* DateTime.now),
              ...(options?.source === undefined ? {} : { source: options.source }),
            };
            yield* writeFile(botId, entryPath(botId, saved), renderEntryFile(saved));
            yield* syncIndexFile(botId, index);
            return { entry: saved, created };
          }),
        ),
      );
    },
  );

  const deleteEntry: BotMemoryStore["Service"]["delete"] = Effect.fn("BotMemoryStore.delete")(
    function* (botId, key) {
      yield* requireSlug(botId, key);
      yield* writeLock.withPermits(1)(
        bots.whileHome(
          botId,
          Effect.gen(function* () {
            yield* fs
              .remove(entryPath(botId, key))
              .pipe(
                Effect.mapError((cause) =>
                  cause.reason._tag === "NotFound"
                    ? failure(botId, `Memory ${keyLabel(key)} does not exist.`)
                    : failure(botId, "The memory could not be deleted.", cause),
                ),
              );
            yield* syncIndexFile(botId, renderIndex(yield* listEntries(botId)));
          }),
        ),
      );
    },
  );

  const search: BotMemoryStore["Service"]["search"] = Effect.fn("BotMemoryStore.search")(
    function* (botId, query) {
      const needle = query.trim().toLowerCase();
      if (needle.length === 0) return yield* failure(botId, "The search query is empty.");
      const matches: Array<BotMemoryMatch> = [];
      for (const entry of yield* listEntries(botId)) {
        const inBody = entry.body.toLowerCase().indexOf(needle);
        if (
          inBody < 0 &&
          !entry.name.toLowerCase().includes(needle) &&
          !entry.description.toLowerCase().includes(needle)
        )
          continue;
        matches.push({
          type: entry.type,
          slug: entry.slug,
          name: entry.name,
          description: entry.description,
          snippet: snippetOf(entry.body, inBody),
        });
        if (matches.length === MAX_SEARCH_MATCHES) break;
      }
      return matches;
    },
  );

  const memoryIndex: BotMemoryStore["Service"]["memoryIndex"] = Effect.fn(
    "BotMemoryStore.memoryIndex",
  )(function* (botId) {
    return yield* writeLock
      .withPermits(1)(
        Effect.gen(function* () {
          const index = renderIndex(yield* listEntries(botId));
          yield* syncIndexFile(botId, index);
          if (Buffer.byteLength(index, "utf8") <= MAX_MEMORY_INDEX_BYTES) return index;
          yield* Effect.logWarning("ignoring oversized bot memory index", { botId });
          return "";
        }),
      )
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("could not read bot memories", { botId, cause }),
        ),
        Effect.orElseSucceed(() => ""),
      );
  });

  return {
    list,
    read,
    write,
    delete: deleteEntry,
    search,
    memoryIndex,
  } satisfies BotMemoryStore["Service"];
});

export const layer = Layer.effect(BotMemoryStore, make);
