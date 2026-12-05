import {
  Bot,
  BOT_MEMORY_BODY_MAX_LENGTH,
  BOT_MEMORY_TYPES,
  BotError,
  type BotId,
  type BotImportInput,
  type BotImportResult,
  type BotMemoryEntry,
  BotMemorySlug,
  type BotMemoryType,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseYamlDocument } from "yaml";

import * as BotMemoryStore from "./BotMemoryStore.ts";
import * as BotStore from "./BotStore.ts";

const MAX_PROFILE_FILE_BYTES = 64 * 1024;
const MAX_NOWLEDGE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SLUG_LENGTH = 64;
const MAX_NAME_LENGTH = 100;
const MAX_DESCRIPTION_LENGTH = 200;

/** A teammate's home: `SOUL.md`, `system_prompt.md`, `memories/` (v1) and its project's `.cindy/memory/` (v2). */
const CINDY_SOUL = "SOUL.md";
const CINDY_SYSTEM_PROMPT = "system_prompt.md";
const CINDY_USER_PROFILE = ["memories", "USER.md"] as const;
const CINDY_MEMORY_DIRS = [["workspace", ".cindy", "memory"], ["memories"]] as const;
/** Derived or template files beside the memory records. */
const CINDY_NON_RECORD_FILES = new Set(["MEMORY.md", "README.md", "USER.md"]);
const CINDY_RECORD_FILE = /^(user|feedback|project|reference|digest)_(.+)\.md$/;
const CINDY_TYPED_STEM = /^(user|feedback|project|reference)(?:[_-]|$)/;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

const isSlug = Schema.is(BotMemorySlug);
const fitsPersona = Schema.is(Bot.fields.persona);
const fitsRules = Schema.is(Bot.fields.rules);
const isMemoryType = (value: unknown): value is BotMemoryType =>
  (BOT_MEMORY_TYPES as ReadonlyArray<unknown>).includes(value);

type ImportedItem = BotImportResult["imported"][number];
type SkippedItem = BotImportResult["skipped"][number];

interface Candidate {
  readonly source: string;
  readonly entry: BotMemoryEntry;
}

export class BotImport extends Context.Service<
  BotImport,
  {
    /** Fills an empty persona and rules from a Cindy teammate folder and adds its memories. */
    readonly importCindy: (input: BotImportInput) => Effect.Effect<BotImportResult, BotError>;
    /** Adds the memories in a Nowledge Mem JSON export. Reads the file only. */
    readonly importNowledge: (input: BotImportInput) => Effect.Effect<BotImportResult, BotError>;
  }
>()("t3/bots/BotImport") {}

const oneLine = (text: string, maxLength: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= maxLength ? line : `${line.slice(0, maxLength - 1).trimEnd()}…`;
};

/** The first non-empty line with Markdown heading and list markers removed. */
const firstLine = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:#+|[-*+]|\d+[.)])\s+/, "").trim())
    .find((line) => line.length > 0) ?? "";

/** Lowercase ASCII words joined by '-', or "" when none survive. */
const slugify = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/[-_]+$/, "");

/** String fields of a leading YAML block. Malformed YAML (Cindy keeps such files readable) yields none. */
const parseFrontmatter = (text: string) => {
  const match = FRONTMATTER.exec(text);
  if (match === null) return { fields: new Map<string, string>(), body: text };
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(match[1]!);
  } catch {
    parsed = undefined;
  }
  const fields = new Map<string, string>();
  if (typeof parsed === "object" && parsed !== null) {
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") fields.set(key, value);
    }
  }
  return { fields, body: match[2]! };
};

const bodyProblem = (body: string) =>
  body.length === 0
    ? "It is empty."
    : body.length > BOT_MEMORY_BODY_MAX_LENGTH
      ? `Its text is longer than ${BOT_MEMORY_BODY_MAX_LENGTH} characters.`
      : null;

/** A Cindy memory record, or why it is not imported. Typed records are `<type>_<slug>.md`. */
function cindyMemoryCandidate(fileName: string, text: string): BotMemoryEntry | string {
  const stem = fileName.replace(/\.md$/i, "");
  const { fields, body: rawBody } = parseFrontmatter(text);
  const record = CINDY_RECORD_FILE.exec(fileName);
  const declaredType = fields.get("type");
  if (record?.[1] === "digest" || declaredType === "digest") {
    return "Cindy digests are conversation summaries, not curated memories.";
  }
  const type: BotMemoryType = isMemoryType(declaredType)
    ? declaredType
    : isMemoryType(record?.[1])
      ? record[1]
      : ((CINDY_TYPED_STEM.exec(stem.toLowerCase())?.[1] as BotMemoryType | undefined) ??
        "project");
  const rawSlug = record?.[2] ?? stem;
  const slug = isSlug(rawSlug) ? rawSlug : slugify(rawSlug) || "memory";
  const body = rawBody.trim();
  const problem = bodyProblem(body);
  if (problem !== null) return problem;
  const heading = /^#\s+(.+?)\s*$/m.exec(body)?.[1];
  const name = oneLine(
    fields.get("title") || fields.get("name") || heading || stem.replace(/[_-]+/g, " "),
    MAX_NAME_LENGTH,
  );
  const description = oneLine(
    fields.get("description") || firstLine(body) || name,
    MAX_DESCRIPTION_LENGTH,
  );
  return { type, slug, name: name || slug, description: description || slug, body };
}

/**
 * Nowledge Mem's unit types onto ours: preferences describe the user; procedures and learnings
 * are guidance for how to work; decisions, plans, context and events are project state. A fact,
 * or a memory with no known type, is a reference when it holds a link and project state otherwise.
 */
function nowledgeMemoryType(unitType: string | null | undefined, content: string): BotMemoryType {
  switch (unitType?.trim().toLowerCase()) {
    case "preference":
      return "user";
    case "procedure":
    case "learning":
      return "feedback";
    case "decision":
    case "plan":
    case "context":
    case "event":
      return "project";
    default:
      return /https?:\/\/\S/.test(content) ? "reference" : "project";
  }
}

/** One memory as `nmem --json` prints it; other fields are ignored. */
const NowledgeMemory = Schema.Struct({
  title: Schema.optional(Schema.NullOr(Schema.String)),
  content: Schema.String,
  unit_type: Schema.optional(Schema.NullOr(Schema.String)),
  importance: Schema.optional(Schema.NullOr(Schema.Number)),
});
const decodeNowledgeMemory = Schema.decodeUnknownOption(NowledgeMemory);

/** A bare array of memories, or an object holding them under `memories`. */
const NowledgeExport = Schema.fromJsonString(
  Schema.Union([
    Schema.Array(Schema.Unknown),
    Schema.Struct({ memories: Schema.Array(Schema.Unknown) }),
  ]),
);
const decodeNowledgeExport = Schema.decodeUnknownOption(NowledgeExport);

const nowledgeCandidates = (items: ReadonlyArray<unknown>) => {
  const candidates: Array<Candidate & { readonly importance: number }> = [];
  const skipped: Array<SkippedItem> = [];
  items.forEach((raw, index) => {
    const decoded = decodeNowledgeMemory(raw);
    const id =
      typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "string"
        ? raw.id
        : undefined;
    const source = id ?? `#${index + 1}`;
    if (Option.isNone(decoded)) {
      skipped.push({ source, reason: "It has no text content." });
      return;
    }
    const memory = decoded.value;
    const body = memory.content.trim();
    const problem = bodyProblem(body);
    if (problem !== null) {
      skipped.push({ source, reason: problem });
      return;
    }
    const title = memory.title?.trim() ?? "";
    const name = oneLine(title || firstLine(body), MAX_NAME_LENGTH);
    const slug = slugify(name) || slugify(`nmem-${id ?? ""}`) || "memory";
    candidates.push({
      source,
      importance: memory.importance ?? 0,
      entry: {
        type: nowledgeMemoryType(memory.unit_type, body),
        slug,
        name,
        description: oneLine(title ? firstLine(body) || title : name, MAX_DESCRIPTION_LENGTH),
        body,
      },
    });
  });
  // When the memory cap cuts the import short, the most important memories get in first.
  candidates.sort((left, right) => right.importance - left.importance);
  return { candidates, skipped };
};

const sameContent = (left: BotMemoryEntry, right: BotMemoryEntry) =>
  left.type === right.type &&
  left.name === right.name &&
  left.description === right.description &&
  left.body === right.body;

/** The slug itself when free, else the first free `<slug>-<n>`. */
const freeSlug = (entry: BotMemoryEntry, existing: ReadonlyArray<BotMemoryEntry>) => {
  const taken = (slug: string) =>
    existing.some((other) => other.type === entry.type && other.slug === slug);
  if (!taken(entry.slug)) return entry.slug;
  for (let suffix = 2; ; suffix++) {
    const tail = `-${suffix}`;
    const slug = `${entry.slug.slice(0, MAX_SLUG_LENGTH - tail.length)}${tail}`;
    if (!taken(slug)) return slug;
  }
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bots = yield* BotStore.BotStore;
  const memories = yield* BotMemoryStore.BotMemoryStore;

  const failure = (botId: BotId, message: string, cause?: unknown) =>
    new BotError({ message, botId, ...(cause === undefined ? {} : { cause }) });

  const requireEntry = Effect.fnUntraced(function* (
    botId: BotId,
    target: string,
    type: "File" | "Directory",
  ) {
    if (!path.isAbsolute(target)) {
      return yield* failure(botId, `${target} is not an absolute path on the server.`);
    }
    const info = yield* fs.stat(target).pipe(Effect.option);
    if (info._tag === "None" || info.value.type !== type) {
      return yield* failure(
        botId,
        `${target} is not a ${type === "File" ? "file" : "folder"} on the server.`,
      );
    }
    return info.value;
  });

  /** Absent: no such file. A string: why it is not read. */
  const readSmallFile = Effect.fnUntraced(function* (filePath: string) {
    const info = yield* fs.stat(filePath).pipe(Effect.option);
    if (info._tag === "None" || info.value.type !== "File") return undefined;
    if (Number(info.value.size) > MAX_PROFILE_FILE_BYTES) {
      return { problem: `It is larger than ${MAX_PROFILE_FILE_BYTES / 1024} KB.` };
    }
    return yield* fs.readFileString(filePath).pipe(
      Effect.map((text) => ({ text })),
      Effect.orElseSucceed(() => ({ problem: "It could not be read." })),
    );
  });

  const writeCandidates = Effect.fnUntraced(function* (
    botId: BotId,
    candidates: ReadonlyArray<Candidate>,
    imported: Array<ImportedItem>,
    skipped: Array<SkippedItem>,
  ) {
    const existing = [...(yield* memories.list(botId))];
    for (const [index, { source, entry }] of candidates.entries()) {
      const duplicate = existing.find((other) => sameContent(other, entry));
      if (duplicate !== undefined) {
        skipped.push({
          source,
          reason: `Already saved as ${duplicate.type}/${duplicate.slug}.`,
        });
        continue;
      }
      if (existing.length >= BotMemoryStore.MAX_MEMORY_ENTRIES_PER_BOT) {
        const rest = candidates.length - index;
        skipped.push({
          source: rest === 1 ? source : `${source} and ${rest - 1} more`,
          reason: `The bot already has ${BotMemoryStore.MAX_MEMORY_ENTRIES_PER_BOT} memories.`,
        });
        break;
      }
      const placed = { ...entry, slug: freeSlug(entry, existing) };
      const problem = yield* memories
        .write(botId, placed, { createOnly: true })
        .pipe(
          Effect.as(null),
          Effect.catchTags({ BotError: (error) => Effect.succeed(error.message) }),
        );
      if (problem !== null) {
        skipped.push({ source, reason: problem });
        continue;
      }
      existing.push(placed);
      imported.push({ source, target: `${placed.type}/${placed.slug}` });
    }
  });

  const importCindy: BotImport["Service"]["importCindy"] = Effect.fn("BotImport.importCindy")(
    function* ({ botId, path: root }) {
      const bot = yield* bots.get(botId);
      yield* requireEntry(botId, root, "Directory");
      const memoryDirs: Array<{ readonly label: string; readonly dir: string }> = [];
      for (const segments of CINDY_MEMORY_DIRS) {
        const dir = path.join(root, ...segments);
        const info = yield* fs.stat(dir).pipe(Effect.option);
        if (info._tag === "Some" && info.value.type === "Directory") {
          memoryDirs.push({ label: segments.join("/"), dir });
        }
      }
      const soul = yield* readSmallFile(path.join(root, CINDY_SOUL));
      const systemPrompt = yield* readSmallFile(path.join(root, CINDY_SYSTEM_PROMPT));
      if (soul === undefined && systemPrompt === undefined && memoryDirs.length === 0) {
        return yield* failure(
          botId,
          `${root} is not a Cindy teammate folder. It has no SOUL.md, system_prompt.md, memories/ or workspace/.cindy/memory/.`,
        );
      }

      const imported: Array<ImportedItem> = [];
      const skipped: Array<SkippedItem> = [];
      const profile: { persona?: string; rules?: string } = {};
      const takeProfileText = (
        source: string,
        target: "persona" | "rules",
        file: typeof soul,
        fits: (text: string) => boolean,
      ) => {
        if (file === undefined) return;
        if ("problem" in file) {
          skipped.push({ source, reason: file.problem });
          return;
        }
        const text = file.text.trim();
        const current = bot[target].trim();
        if (text.length === 0) return;
        if (text === current) skipped.push({ source, reason: "Already imported." });
        else if (current.length > 0)
          skipped.push({ source, reason: `The bot's ${target} is not empty, so it was kept.` });
        else if (!fits(text))
          skipped.push({ source, reason: `It is longer than a bot's ${target} may be.` });
        else {
          profile[target] = text;
          imported.push({ source, target });
        }
      };
      takeProfileText(CINDY_SOUL, "persona", soul, fitsPersona);
      takeProfileText(CINDY_SYSTEM_PROMPT, "rules", systemPrompt, fitsRules);
      if (profile.persona !== undefined || profile.rules !== undefined) {
        yield* bots.update({ id: botId, ...profile });
      }

      const candidates: Array<Candidate> = [];
      const userProfile = yield* readSmallFile(path.join(root, ...CINDY_USER_PROFILE));
      const userProfileSource = CINDY_USER_PROFILE.join("/");
      if (userProfile !== undefined && "problem" in userProfile) {
        skipped.push({ source: userProfileSource, reason: userProfile.problem });
      } else if (userProfile !== undefined && userProfile.text.trim().length > 0) {
        const body = userProfile.text.trim();
        const problem = bodyProblem(body);
        if (problem !== null) skipped.push({ source: userProfileSource, reason: problem });
        else {
          candidates.push({
            source: userProfileSource,
            entry: {
              type: "user",
              slug: "user-profile",
              name: "User profile",
              description: oneLine(firstLine(body) || "User profile", MAX_DESCRIPTION_LENGTH),
              body,
            },
          });
        }
      }
      for (const { label, dir } of memoryDirs) {
        const names = yield* fs
          .readDirectory(dir)
          .pipe(Effect.mapError((cause) => failure(botId, `${dir} could not be read.`, cause)));
        for (const name of names.toSorted()) {
          if (!name.endsWith(".md") || name.startsWith(".") || CINDY_NON_RECORD_FILES.has(name)) {
            continue;
          }
          const source = `${label}/${name}`;
          const file = yield* readSmallFile(path.join(dir, name));
          if (file === undefined) continue;
          if ("problem" in file) {
            skipped.push({ source, reason: file.problem });
            continue;
          }
          const entry = cindyMemoryCandidate(name, file.text);
          if (typeof entry === "string") skipped.push({ source, reason: entry });
          else candidates.push({ source, entry });
        }
      }
      yield* writeCandidates(botId, candidates, imported, skipped);
      return { imported, skipped };
    },
  );

  const importNowledge: BotImport["Service"]["importNowledge"] = Effect.fn(
    "BotImport.importNowledge",
  )(function* ({ botId, path: filePath }) {
    yield* bots.get(botId);
    const info = yield* requireEntry(botId, filePath, "File");
    if (Number(info.size) > MAX_NOWLEDGE_FILE_BYTES) {
      return yield* failure(
        botId,
        `${filePath} is larger than ${MAX_NOWLEDGE_FILE_BYTES / 1024 / 1024} MB.`,
      );
    }
    const text = yield* fs
      .readFileString(filePath)
      .pipe(Effect.mapError((cause) => failure(botId, `${filePath} could not be read.`, cause)));
    const parsed = decodeNowledgeExport(text);
    if (Option.isNone(parsed)) {
      return yield* failure(
        botId,
        `${filePath} is not a Nowledge Mem JSON export: expected a list of memories, or an object with a "memories" list.`,
      );
    }
    const items = "memories" in parsed.value ? parsed.value.memories : parsed.value;
    const { candidates, skipped } = nowledgeCandidates(items);
    const imported: Array<ImportedItem> = [];
    yield* writeCandidates(botId, candidates, imported, skipped);
    return { imported, skipped };
  });

  return { importCindy, importNowledge } satisfies BotImport["Service"];
});

export const layer = Layer.effect(BotImport, make);
