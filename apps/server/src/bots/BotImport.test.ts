import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { BotId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as BotImport from "./BotImport.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";
import * as BotStore from "./BotStore.ts";

const withImport = <A, E>(
  body: (
    fixtures: string,
  ) => Effect.Effect<
    A,
    E,
    | BotImport.BotImport
    | BotStore.BotStore
    | BotMemoryStore.BotMemoryStore
    | FileSystem.FileSystem
    | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-bot-import-" });
    const fixtures = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-bot-import-fixtures-" });
    return yield* body(fixtures).pipe(
      Effect.provide(
        BotImport.layer.pipe(
          Layer.provideMerge(BotMemoryStore.layer),
          Layer.provideMerge(BotStore.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const writeFiles = (root: string, files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const [relative, contents] of Object.entries(files)) {
      const filePath = path.join(root, relative);
      yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
      yield* fs.writeFileString(filePath, contents);
    }
  });

const listKeys = (botId: BotId) =>
  Effect.gen(function* () {
    const entries = yield* (yield* BotMemoryStore.BotMemoryStore).list(botId);
    return entries.map((entry) => `${entry.type}/${entry.slug}`);
  });

// Laid out as a Cindy teammate home: SOUL.md and system_prompt.md at the root, the v1
// `memories/` folder with USER.md, and the v2 project memory in `workspace/.cindy/memory/`.
const TONE = [
  "---",
  'title: "Reply tone"',
  "description: Short answers, no filler",
  "type: feedback",
  "updatedAt: 2026-11-02T10:00:00.000Z",
  "---",
  "",
  "Keep replies short. Skip pleasantries.",
  "",
].join("\n");

const CINDY_TEAMMATE = {
  "SOUL.md": "# Scout\n\nA calm research partner.\n",
  "system_prompt.md": "Never push to main.\n",
  "config.json": '{"memory": true}',
  "memories/USER.md": "# About the user\n\nA student in Suzhou who writes Swift.\n",
  "memories/MEMORY.md": "- [feedback_tone.md] Reply tone — Short answers, no filler\n",
  "memories/README.md": "How memories work.\n",
  "memories/feedback_tone.md": TONE,
  "memories/digest_2026-11-01.md":
    "---\ntitle: Digest\ndescription: Compacted\ntype: digest\nupdatedAt: 2026-11-01T00:00:00.000Z\n---\n\nSummary.\n",
  "workspace/.cindy/memory/MEMORY.md": "Curated core.\n",
  "workspace/.cindy/memory/feedback_tone.md": TONE,
  "workspace/.cindy/memory/project_launch.md":
    "---\ntitle: Launch date\ndescription: The app ships in March\ntype: project\nupdatedAt: 2026-11-03T00:00:00.000Z\n---\n\nThe app ships on 2027-03-01.\n",
  "workspace/.cindy/memory/Reading List.md":
    "# Reading list\n\n- https://example.com/effect-docs\n- The Swift book\n",
  "workspace/.cindy/memory/project_huge.md": `---\ntitle: Huge\ndescription: Too big\ntype: project\n---\n\n${"x".repeat(5_000)}\n`,
};

describe("BotImport.importCindy", () => {
  it.effect("maps a teammate's soul, user profile and memory records, and never overwrites", () =>
    withImport((fixtures) =>
      Effect.gen(function* () {
        const service = yield* BotImport.BotImport;
        const store = yield* BotStore.BotStore;
        const memories = yield* BotMemoryStore.BotMemoryStore;
        const path = yield* Path.Path;
        yield* writeFiles(fixtures, CINDY_TEAMMATE);
        const bot = yield* store.create({ displayName: "Scout", rules: "Keep it short." });
        // Same slug, different content: the import takes the next free slug.
        yield* memories.write(bot.id, {
          type: "project",
          slug: "launch",
          name: "Launch venue",
          description: "Where the launch happens",
          body: "The launch is online.",
        });

        const result = yield* service.importCindy({ botId: bot.id, path: fixtures });

        assert.deepEqual(result.imported, [
          { source: "SOUL.md", target: "persona" },
          { source: "memories/USER.md", target: "user/user-profile" },
          { source: "workspace/.cindy/memory/Reading List.md", target: "project/reading-list" },
          { source: "workspace/.cindy/memory/feedback_tone.md", target: "feedback/tone" },
          { source: "workspace/.cindy/memory/project_launch.md", target: "project/launch-2" },
        ]);
        assert.deepEqual(result.skipped, [
          {
            source: "system_prompt.md",
            reason: "The bot's rules is not empty, so it was kept.",
          },
          {
            source: "workspace/.cindy/memory/project_huge.md",
            reason: "Its text is longer than 4000 characters.",
          },
          {
            source: "memories/digest_2026-11-01.md",
            reason: "Cindy digests are conversation summaries, not curated memories.",
          },
          { source: "memories/feedback_tone.md", reason: "Already saved as feedback/tone." },
        ]);

        const updated = yield* store.get(bot.id);
        assert.equal(updated.persona, "# Scout\n\nA calm research partner.");
        assert.equal(updated.rules, "Keep it short.");
        assert.deepEqual(yield* memories.read(bot.id, { type: "feedback", slug: "tone" }), {
          type: "feedback",
          slug: "tone",
          name: "Reply tone",
          description: "Short answers, no filler",
          body: "Keep replies short. Skip pleasantries.",
          updatedAt: "1970-01-01T00:00:00.000Z",
        });
        assert.equal(
          (yield* memories.read(bot.id, { type: "project", slug: "launch" })).body,
          "The launch is online.",
        );
        assert.include(yield* memories.read(bot.id, { type: "project", slug: "reading-list" }), {
          name: "Reading list",
          description: "Reading list",
        });

        const again = yield* service.importCindy({
          botId: bot.id,
          path: path.join(fixtures, "."),
        });
        assert.deepEqual(again.imported, []);
        assert.deepEqual(
          again.skipped.map((item) => item.reason),
          [
            "Already imported.",
            "The bot's rules is not empty, so it was kept.",
            "Its text is longer than 4000 characters.",
            "Cindy digests are conversation summaries, not curated memories.",
            "Already saved as user/user-profile.",
            "Already saved as project/reading-list.",
            "Already saved as feedback/tone.",
            "Already saved as project/launch-2.",
            "Already saved as feedback/tone.",
          ],
        );
        assert.lengthOf(yield* listKeys(bot.id), 5);
      }),
    ),
  );

  it.effect("refuses a relative path and a folder that is not a teammate", () =>
    withImport((fixtures) =>
      Effect.gen(function* () {
        const service = yield* BotImport.BotImport;
        const bot = yield* (yield* BotStore.BotStore).create({ displayName: "Scout" });
        yield* writeFiles(fixtures, { "notes.txt": "hello" });

        const relative = yield* service
          .importCindy({ botId: bot.id, path: "teammates/scout" })
          .pipe(Effect.flip);
        assert.equal(relative.message, "teammates/scout is not an absolute path on the server.");
        const plain = yield* service
          .importCindy({ botId: bot.id, path: fixtures })
          .pipe(Effect.flip);
        assert.include(plain.message, "is not a Cindy teammate folder.");
        assert.deepEqual(yield* listKeys(bot.id), []);
      }),
    ),
  );
});

const NOWLEDGE_EXPORT = {
  memories: [
    {
      id: "6a0c",
      title: "Prefers Chinese replies",
      content: "The user wants replies in Chinese.",
      unit_type: "preference",
      importance: 0.9,
    },
    {
      id: "77b1",
      title: "Release checklist",
      content: "Run the tests, then tag the release.",
      unit_type: "procedure",
      importance: 0.5,
    },
    {
      id: "8c2d",
      title: "Effect docs",
      content: "Effect's reference lives at https://effect.website/docs",
      unit_type: "fact",
    },
    {
      id: "9d3e",
      title: "发布签名证书",
      content: "签名证书在首次公开发布后不能更换。",
      unit_type: "decision",
      importance: 0.7,
    },
    {
      id: "a4f0",
      title: "Release checklist",
      content: "Bump the version before tagging.",
      unit_type: "learning",
      importance: 0.4,
    },
    { id: "b5a1", title: "No content" },
    { id: "c6b2", title: "Too long", content: "y".repeat(4_001) },
  ],
};

describe("BotImport.importNowledge", () => {
  it.effect("maps unit types onto memory types and suffixes colliding slugs", () =>
    withImport((fixtures) =>
      Effect.gen(function* () {
        const service = yield* BotImport.BotImport;
        const memories = yield* BotMemoryStore.BotMemoryStore;
        const path = yield* Path.Path;
        const bot = yield* (yield* BotStore.BotStore).create({ displayName: "Scout" });
        const file = path.join(fixtures, "nmem-export.json");
        yield* writeFiles(fixtures, { "nmem-export.json": JSON.stringify(NOWLEDGE_EXPORT) });

        const result = yield* service.importNowledge({ botId: bot.id, path: file });

        assert.deepEqual(result.imported, [
          { source: "6a0c", target: "user/prefers-chinese-replies" },
          { source: "9d3e", target: "project/nmem-9d3e" },
          { source: "77b1", target: "feedback/release-checklist" },
          { source: "a4f0", target: "feedback/release-checklist-2" },
          { source: "8c2d", target: "reference/effect-docs" },
        ]);
        assert.deepEqual(result.skipped, [
          { source: "b5a1", reason: "It has no text content." },
          { source: "c6b2", reason: "Its text is longer than 4000 characters." },
        ]);
        assert.deepEqual(yield* memories.read(bot.id, { type: "project", slug: "nmem-9d3e" }), {
          type: "project",
          slug: "nmem-9d3e",
          name: "发布签名证书",
          description: "签名证书在首次公开发布后不能更换。",
          body: "签名证书在首次公开发布后不能更换。",
          updatedAt: "1970-01-01T00:00:00.000Z",
        });
      }),
    ),
  );

  it.effect("stops at the memory cap, most important first, and reports the rest", () =>
    withImport((fixtures) =>
      Effect.gen(function* () {
        const service = yield* BotImport.BotImport;
        const memories = yield* BotMemoryStore.BotMemoryStore;
        const path = yield* Path.Path;
        const bot = yield* (yield* BotStore.BotStore).create({ displayName: "Scout" });
        for (let index = 1; index < BotMemoryStore.MAX_MEMORY_ENTRIES_PER_BOT; index++) {
          yield* memories.write(bot.id, {
            type: "project",
            slug: `m${index}`,
            name: `M${index}`,
            description: "x",
            body: "x",
          });
        }
        const file = path.join(fixtures, "export.json");
        yield* writeFiles(fixtures, {
          "export.json": JSON.stringify([
            { id: "low", content: "Low.", importance: 0.1 },
            { id: "high", content: "High.", importance: 0.9 },
            { id: "mid", content: "Mid.", importance: 0.5 },
          ]),
        });

        const result = yield* service.importNowledge({ botId: bot.id, path: file });
        assert.deepEqual(result.imported, [{ source: "high", target: "project/high" }]);
        assert.deepEqual(result.skipped, [
          { source: "mid and 1 more", reason: "The bot already has 100 memories." },
        ]);
      }),
    ),
  );

  it.effect("refuses a file that is not a JSON export", () =>
    withImport((fixtures) =>
      Effect.gen(function* () {
        const service = yield* BotImport.BotImport;
        const path = yield* Path.Path;
        const bot = yield* (yield* BotStore.BotStore).create({ displayName: "Scout" });
        yield* writeFiles(fixtures, { "export.json": '{"memories": 3}', "broken.json": "{" });
        for (const name of ["export.json", "broken.json"]) {
          const error = yield* service
            .importNowledge({ botId: bot.id, path: path.join(fixtures, name) })
            .pipe(Effect.flip);
          assert.include(error.message, "is not a Nowledge Mem JSON export");
        }
        const missing = yield* service
          .importNowledge({ botId: bot.id, path: path.join(fixtures, "missing.json") })
          .pipe(Effect.flip);
        assert.include(missing.message, "is not a file on the server.");
      }),
    ),
  );
});
