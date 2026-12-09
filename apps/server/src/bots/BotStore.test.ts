import { BOT_AVATAR_IMAGE_MAX_BYTES, BotId, botThreadTag, ThreadId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { resolveBotIdentity } from "./identity.ts";
import * as BotStore from "./BotStore.ts";

const UNKNOWN_BOT = BotId.make("00000000-0000-4000-8000-000000000000");

const storeLayer = (baseDir: string) =>
  BotStore.layer.pipe(Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)));

/** Runs `body` against a store over `baseDir`, so a second call reloads the same files. */
const withStore = <A, E, R>(baseDir: string, body: Effect.Effect<A, E, R>) =>
  body.pipe(Effect.provide(storeLayer(baseDir)));

const withTempDir = <A, E, R>(body: (baseDir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-bots-" });
    return yield* body(baseDir);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const newUuid = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return yield* random.uuidV4();
});

describe("BotStore", () => {
  it.effect("creates, reads, updates and deletes a bot on disk", () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const created = yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            const { botsDir } = yield* ServerConfig.ServerConfig;
            const bot = yield* bots.create({ displayName: "Scout", persona: "Curious." });
            const directory = path.join(botsDir, bot.id);
            for (const name of ["bot.json", "memories", "skills", "workspace"]) {
              assert.isTrue(yield* fs.exists(path.join(directory, name)), name);
            }
            assert.deepEqual(yield* bots.get(bot.id), bot);

            const renamed = yield* bots.update({ id: bot.id, displayName: "Ranger" });
            assert.equal(renamed.displayName, "Ranger");
            assert.equal(renamed.persona, "Curious.");
            assert.equal(renamed.createdAt, bot.createdAt);
            return renamed;
          }),
        );

        // A fresh store reads what the first one wrote.
        yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            const { botsDir } = yield* ServerConfig.ServerConfig;
            assert.deepEqual(yield* bots.list, [created]);

            yield* bots.delete(created.id);
            assert.isFalse(yield* fs.exists(path.join(botsDir, created.id)));
            assert.deepEqual(yield* bots.list, []);
            const missing = yield* bots.get(created.id).pipe(Effect.flip);
            assert.equal(missing._tag, "BotError");
          }),
        );
      }),
    ),
  );

  it.effect("migrates stored and incoming character looks without losing their material", () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const legacy = {
          kind: "character",
          shape: "capsule",
          color: "magenta",
          material: "braille",
        } as const;
        const expected = { ...legacy, shape: "pillar", color: "pink" };
        const created = yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            const bot = yield* bots.create({ displayName: "Lumi", avatar: legacy });
            assert.deepEqual(bot.avatar, expected);
            const updated = yield* bots.update({ id: bot.id, avatar: legacy });
            assert.deepEqual(updated.avatar, expected);
            return updated;
          }),
        );
        const file = path.join(baseDir, "userdata", "bots", created.id, "bot.json");
        yield* fs.writeFileString(file, JSON.stringify({ ...created, avatar: legacy }));
        yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            assert.deepEqual((yield* bots.get(created.id)).avatar, expected);
            yield* bots.update({ id: created.id, displayName: "Lumi migrated" });
          }),
        );
        const saved = JSON.parse(yield* fs.readFileString(file));
        assert.deepEqual(saved.avatar, expected);
      }),
    ),
  );

  it.effect("rejects an unknown bot and an invalid one", () =>
    withTempDir((baseDir) =>
      withStore(
        baseDir,
        Effect.gen(function* () {
          const bots = yield* BotStore.BotStore;
          const updateMissing = yield* bots
            .update({ id: UNKNOWN_BOT, displayName: "Nobody" })
            .pipe(Effect.flip);
          assert.equal(updateMissing.botId, UNKNOWN_BOT);
          const deleteMissing = yield* bots.delete(UNKNOWN_BOT).pipe(Effect.flip);
          assert.equal(deleteMissing.botId, UNKNOWN_BOT);

          // Server-side callers skip RPC decoding; the store still refuses what the schema does.
          const tooLong = yield* bots.create({ displayName: "x".repeat(65) }).pipe(Effect.flip);
          assert.equal(tooLong._tag, "BotError");
          assert.deepEqual(yield* bots.list, []);
        }),
      ),
    ),
  );

  it.effect("keeps at most one primary bot", () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const ids = yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            const first = yield* bots.create({ displayName: "First", primary: true });
            const second = yield* bots.create({ displayName: "Second", primary: true });
            const primaries = () =>
              Effect.map(bots.list, (list) =>
                list.filter((bot) => bot.primary).map((bot) => bot.id),
              );
            assert.deepEqual(yield* primaries(), [second.id]);

            yield* bots.update({ id: first.id, primary: true });
            assert.deepEqual(yield* primaries(), [first.id]);
            return { first: first.id, second: second.id };
          }),
        );
        // The cleared flag was written to disk too, not only to the cache.
        yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            assert.isTrue((yield* bots.get(ids.first)).primary);
            assert.isFalse((yield* bots.get(ids.second)).primary);
          }),
        );
      }),
    ),
  );

  it.effect("skips corrupt and mismatched bot files without failing to start", () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const good = yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            return yield* bots.create({ displayName: "Good" });
          }),
        );
        const botsDir = path.join(baseDir, "userdata", "bots");
        const corrupt = path.join(botsDir, "11111111-1111-4111-8111-111111111111");
        yield* fs.makeDirectory(corrupt, { recursive: true });
        yield* fs.writeFileString(path.join(corrupt, "bot.json"), "{ not json");
        const mismatched = path.join(botsDir, "22222222-2222-4222-8222-222222222222");
        yield* fs.makeDirectory(mismatched, { recursive: true });
        yield* fs.copyFile(
          path.join(botsDir, good.id, "bot.json"),
          path.join(mismatched, "bot.json"),
        );
        yield* fs.makeDirectory(path.join(botsDir, "33333333-3333-4333-8333-333333333333"));
        yield* fs.makeDirectory(path.join(botsDir, "not-a-bot"));

        yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            assert.deepEqual(
              (yield* bots.list).map((bot) => bot.id),
              [good.id],
            );
          }),
        );
      }),
    ),
  );

  it.effect("ignores deprecated workStyle on disk and strips it atomically on startup", () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const saved = yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            return yield* bots.create({ displayName: "Old" });
          }),
        );
        const file = path.join(baseDir, "userdata", "bots", saved.id, "bot.json");
        const parsed = JSON.parse(yield* fs.readFileString(file));
        yield* fs.writeFileString(file, JSON.stringify({ ...parsed, workStyle: "mixed" }));

        yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            const loaded = yield* bots.get(saved.id);
            assert.equal(loaded.displayName, "Old");
            const rewritten = JSON.parse(yield* fs.readFileString(file));
            assert.isFalse(Object.hasOwn(rewritten, "workStyle"));
          }),
        );
      }),
    ),
  );

  it.effect("applies concurrent updates to different fields without losing either", () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const id = yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            const bot = yield* bots.create({ displayName: "Busy" });
            const updates = Array.from({ length: 20 }, (_, index) =>
              index % 2 === 0
                ? bots.update({ id: bot.id, persona: `persona ${index}` })
                : bots.update({ id: bot.id, rules: `rules ${index}` }),
            );
            yield* Effect.all(updates, { concurrency: "unbounded" });
            const after = yield* bots.get(bot.id);
            assert.match(after.persona, /^persona \d+$/);
            assert.match(after.rules, /^rules \d+$/);
            return bot.id;
          }),
        );
        yield* withStore(
          baseDir,
          Effect.gen(function* () {
            const bots = yield* BotStore.BotStore;
            const after = yield* bots.get(id);
            assert.match(after.persona, /^persona \d+$/);
            assert.match(after.rules, /^rules \d+$/);
          }),
        );
      }),
    ),
  );

  it.effect("streams the list after each change", () =>
    withTempDir((baseDir) =>
      withStore(
        baseDir,
        Effect.gen(function* () {
          const bots = yield* BotStore.BotStore;
          const first = yield* bots.create({ displayName: "Before" });
          const subscribed = yield* Deferred.make<void>();
          const snapshots = yield* bots.streamChanges.pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.take(2),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(subscribed);
          const second = yield* bots.create({ displayName: "After" });
          const collected = yield* Fiber.join(snapshots);
          assert.deepEqual(
            [...collected].map((list) => list.map((bot) => bot.id)),
            [[first.id], [first.id, second.id]],
          );
        }),
      ),
    ),
  );

  describe("picture avatars", () => {
    const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
    const AVATAR_NAME = /^avatar-[0-9a-f-]{36}\.(png|jpg)$/;

    /** A pending upload as the attachment upload route leaves it. */
    const upload = (bytes: Uint8Array, extension = ".png") =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });
        const id = `pending-${yield* newUuid}`;
        yield* fs.writeFile(path.join(attachmentsDir, `${id}${extension}`), bytes);
        return id;
      });

    const avatarPath = (botId: BotId, assetId: string) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { botsDir } = yield* ServerConfig.ServerConfig;
        return path.join(botsDir, botId, assetId);
      });

    const imageAssetId = (avatar: { readonly kind: string; readonly assetId?: string }) => {
      assert.equal(avatar.kind, "image");
      return avatar.assetId ?? "";
    };

    it.effect("stores the upload with the bot under a name taken from its bytes", () =>
      withTempDir((baseDir) =>
        withStore(
          baseDir,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const bots = yield* BotStore.BotStore;
            const pending = yield* upload(JPEG, ".png");
            const bot = yield* bots.create({
              displayName: "Pic",
              avatar: { kind: "image", assetId: pending },
            });
            const assetId = imageAssetId(bot.avatar);
            assert.match(assetId, AVATAR_NAME);
            assert.isTrue(assetId.endsWith(".jpg"));
            assert.deepEqual(yield* fs.readFile(yield* avatarPath(bot.id, assetId)), JPEG);
            assert.deepEqual(yield* bots.avatarFile(bot.id, assetId), {
              path: yield* avatarPath(bot.id, assetId),
              mimeType: "image/jpeg",
            });
          }),
        ),
      ),
    );

    it.effect("refuses svg, non-image bytes, oversized files, unknown and foreign ids", () =>
      withTempDir((baseDir) =>
        withStore(
          baseDir,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const bots = yield* BotStore.BotStore;
            const { attachmentsDir, botsDir } = yield* ServerConfig.ServerConfig;
            const other = yield* bots.create({
              displayName: "Other",
              avatar: { kind: "image", assetId: yield* upload(PNG) },
            });
            const bot = yield* bots.create({ displayName: "Plain" });

            const svg = yield* upload(
              new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
              ".svg",
            );
            const text = yield* upload(new TextEncoder().encode("not a picture"));
            const oversized = new Uint8Array(BOT_AVATAR_IMAGE_MAX_BYTES + 1);
            oversized.set(PNG);
            const tooLarge = yield* upload(oversized);
            const threadAttachment = `thread-1-${yield* newUuid}`;
            yield* fs.writeFile(path.join(attachmentsDir, `${threadAttachment}.png`), PNG);

            const refusals = [
              [svg, "The bot picture must be a PNG, JPEG, WebP or GIF image."],
              [text, "The bot picture must be a PNG, JPEG, WebP or GIF image."],
              [tooLarge, "The bot picture must be 2 MiB or smaller."],
              [
                `pending-${yield* newUuid}`,
                "The bot picture upload was not found. Upload it again.",
              ],
              [imageAssetId(other.avatar), "The bot picture must be a new upload."],
              [threadAttachment, "The bot picture must be a new upload."],
              ["../bot.json", "The bot picture must be a new upload."],
            ] as const;
            for (const [assetId, message] of refusals) {
              const error = yield* bots
                .update({ id: bot.id, avatar: { kind: "image", assetId } })
                .pipe(Effect.flip);
              assert.equal(error.message, message, assetId);
              assert.equal(error.botId, bot.id);
            }
            const created = yield* bots
              .create({ displayName: "Svg", avatar: { kind: "image", assetId: svg } })
              .pipe(Effect.flip);
            assert.equal(created._tag, "BotError");

            assert.equal((yield* bots.get(bot.id)).avatar.kind, "emoji");
            assert.deepEqual((yield* fs.readDirectory(path.join(botsDir, bot.id))).toSorted(), [
              "bot.json",
              "memories",
              "skills",
              "workspace",
            ]);
            assert.deepEqual(
              (yield* bots.list).map((entry) => entry.displayName),
              ["Other", "Plain"],
            );
          }),
        ),
      ),
    );

    it.effect("deletes the old picture once the new avatar is saved", () =>
      withTempDir((baseDir) =>
        withStore(
          baseDir,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const bots = yield* BotStore.BotStore;
            const bot = yield* bots.create({
              displayName: "Pic",
              avatar: { kind: "image", assetId: yield* upload(PNG) },
            });
            const first = imageAssetId(bot.avatar);

            const replaced = yield* bots.update({
              id: bot.id,
              avatar: { kind: "image", assetId: yield* upload(JPEG) },
            });
            const second = imageAssetId(replaced.avatar);
            assert.notEqual(second, first);
            assert.isFalse(yield* fs.exists(yield* avatarPath(bot.id, first)));
            assert.isTrue(yield* fs.exists(yield* avatarPath(bot.id, second)));
            assert.isUndefined(yield* bots.avatarFile(bot.id, first));

            yield* bots.update({
              id: bot.id,
              avatar: { kind: "emoji", emoji: "🦊", color: "#000000" },
            });
            assert.isFalse(yield* fs.exists(yield* avatarPath(bot.id, second)));
            assert.isUndefined(yield* bots.avatarFile(bot.id, second));
          }),
        ),
      ),
    );

    it.effect("a retry with the same upload, or the stored name, changes nothing", () =>
      withTempDir((baseDir) =>
        withStore(
          baseDir,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const bots = yield* BotStore.BotStore;
            const { attachmentsDir } = yield* ServerConfig.ServerConfig;
            const bot = yield* bots.create({ displayName: "Pic" });
            const pending = yield* upload(PNG);
            const saved = yield* bots.update({
              id: bot.id,
              avatar: { kind: "image", assetId: pending },
            });
            const assetId = imageAssetId(saved.avatar);
            // The caller discards the upload once the whole operation succeeds.
            yield* fs.remove(path.join(attachmentsDir, `${pending}.png`));

            const retried = yield* bots.update({
              id: bot.id,
              avatar: { kind: "image", assetId: pending },
            });
            assert.deepEqual(retried.avatar, saved.avatar);
            const unchanged = yield* bots.update({
              id: bot.id,
              avatar: { kind: "image", assetId },
            });
            assert.deepEqual(unchanged.avatar, saved.avatar);
            assert.isTrue(yield* fs.exists(yield* avatarPath(bot.id, assetId)));
          }),
        ),
      ),
    );
  });

  describe("disk hot-reload", () => {
    const FIXED_TIMESTAMP = "2026-01-01T00:00:00.000Z";

    const nextSnapshot = <A>(queue: Queue.Queue<A>) =>
      Queue.take(queue).pipe(Effect.timeout(Duration.seconds(3)));

    const takeUntil = <A>(queue: Queue.Queue<A>, predicate: (value: A) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const item = yield* nextSnapshot(queue);
          if (predicate(item)) return item;
        }
      });

    it.live("reloads edited bot.json on disk, streams changes, and updates resolved identity", () =>
      withTempDir((baseDir) =>
        withStore(
          baseDir,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const bots = yield* BotStore.BotStore;
            const { botsDir } = yield* ServerConfig.ServerConfig;

            const created = yield* bots.create({
              displayName: "Lumi",
              persona: "Original persona.",
              rules: "Original rule.",
            });
            const seen = yield* Queue.unbounded<
              ReadonlyArray<{
                readonly id: BotId;
                readonly displayName: string;
                readonly persona: string;
              }>
            >();
            const watcherFiber = yield* bots.streamChanges.pipe(
              Stream.runForEach((list) => Queue.offer(seen, list)),
              Effect.forkChild,
            );
            const initial = yield* nextSnapshot(seen);
            assert.equal(initial[0]?.persona, "Original persona.");

            const botFile = path.join(botsDir, created.id, "bot.json");
            const diskBot = JSON.parse(yield* fs.readFileString(botFile));
            yield* fs.writeFileString(
              botFile,
              JSON.stringify(
                {
                  ...diskBot,
                  displayName: "Lumi Prime",
                  persona: "Updated persona from disk.",
                  rules: "Updated rule from disk.",
                },
                null,
                2,
              ),
            );

            const streamed = yield* takeUntil(
              seen,
              (list) => list[0]?.persona === "Updated persona from disk.",
            );
            assert.equal(streamed[0]?.displayName, "Lumi Prime");

            const reloaded = yield* bots.get(created.id);
            assert.equal(reloaded.displayName, "Lumi Prime");
            assert.equal(reloaded.rules, "Updated rule from disk.");

            const identity = yield* resolveBotIdentity(bots, undefined, {
              id: ThreadId.make("thread-hot-reload"),
              tags: [botThreadTag(created.id)],
            });
            assert.isDefined(identity);
            assert.include(identity.text, "Updated persona from disk.");
            assert.include(identity.text, "Updated rule from disk.");
            assert.include(identity.text, '"Lumi Prime"');

            yield* Fiber.interrupt(watcherFiber);
          }),
        ),
      ),
    );

    it.live(
      "ignores malformed/partial writes without dropping the bot and recovers on valid JSON",
      () =>
        withTempDir((baseDir) =>
          withStore(
            baseDir,
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const bots = yield* BotStore.BotStore;
              const { botsDir } = yield* ServerConfig.ServerConfig;

              const stable = yield* bots.create({ displayName: "Stable", persona: "Steady." });
              const sentinel = yield* bots.create({ displayName: "Sentinel", persona: "Before." });
              const seen =
                yield* Queue.unbounded<
                  ReadonlyArray<{ readonly id: BotId; readonly persona: string }>
                >();
              const watcherFiber = yield* bots.streamChanges.pipe(
                Stream.runForEach((list) => Queue.offer(seen, list)),
                Effect.forkChild,
              );
              yield* nextSnapshot(seen);

              const stableFile = path.join(botsDir, stable.id, "bot.json");
              const sentinelFile = path.join(botsDir, sentinel.id, "bot.json");
              const stableDisk = JSON.parse(yield* fs.readFileString(stableFile));
              const sentinelDisk = JSON.parse(yield* fs.readFileString(sentinelFile));

              // Corrupt stable's bot.json while triggering a valid reload via sentinel.
              yield* fs.writeFileString(stableFile, '{ "id": "truncated');
              yield* fs.writeFileString(
                sentinelFile,
                JSON.stringify({ ...sentinelDisk, persona: "After." }, null, 2),
              );
              const afterCorrupt = yield* takeUntil(seen, (list) =>
                list.some((bot) => bot.id === sentinel.id && bot.persona === "After."),
              );
              assert.equal(afterCorrupt.find((bot) => bot.id === stable.id)?.persona, "Steady.");

              // Once valid JSON lands, it hot-reloads cleanly.
              yield* fs.writeFileString(
                stableFile,
                JSON.stringify({ ...stableDisk, persona: "Recovered." }, null, 2),
              );
              yield* takeUntil(seen, (list) =>
                list.some((bot) => bot.id === stable.id && bot.persona === "Recovered."),
              );
              assert.equal((yield* bots.get(stable.id)).persona, "Recovered.");

              yield* Fiber.interrupt(watcherFiber);
            }),
          ),
        ),
    );

    it.live("reloads newly added and removed bot directories on disk", () =>
      withTempDir((baseDir) =>
        withStore(
          baseDir,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const bots = yield* BotStore.BotStore;
            const { botsDir } = yield* ServerConfig.ServerConfig;

            const seen =
              yield* Queue.unbounded<
                ReadonlyArray<{ readonly id: BotId; readonly displayName: string }>
              >();
            const watcherFiber = yield* bots.streamChanges.pipe(
              Stream.runForEach((list) => Queue.offer(seen, list)),
              Effect.forkChild,
            );
            assert.deepEqual(yield* nextSnapshot(seen), []);

            const externalId = BotId.make(yield* newUuid);
            const externalDir = path.join(botsDir, externalId);
            yield* fs.makeDirectory(externalDir, { recursive: true });
            yield* fs.writeFileString(
              path.join(externalDir, "bot.json"),
              JSON.stringify(
                {
                  id: externalId,
                  displayName: "External",
                  avatar: { kind: "emoji", emoji: "🛰️", color: "#0ea5e9" },
                  persona: "Added on disk.",
                  rules: "",
                  modelChain: [],
                  primary: false,
                  private: false,
                  mainThreadId: null,
                  capabilities: {
                    skills: "inherit",
                    mcp: "inherit",
                    tools: "inherit",
                    skillAllow: [],
                    mcpAllow: [],
                    toolAllow: [],
                  },
                  toolPermissions: {},
                  createdAt: FIXED_TIMESTAMP,
                  updatedAt: FIXED_TIMESTAMP,
                },
                null,
                2,
              ),
            );

            const added = yield* takeUntil(seen, (list) =>
              list.some((bot) => bot.id === externalId),
            );
            assert.equal(added.find((bot) => bot.id === externalId)?.displayName, "External");

            yield* fs.remove(externalDir, { recursive: true });
            const afterDelete = yield* takeUntil(
              seen,
              (list) => !list.some((bot) => bot.id === externalId),
            );
            assert.deepEqual(afterDelete, []);

            yield* Fiber.interrupt(watcherFiber);
          }),
        ),
      ),
    );

    it.live("does not emit duplicate changes on self-writes", () =>
      withTempDir((baseDir) =>
        withStore(
          baseDir,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const bots = yield* BotStore.BotStore;
            const { botsDir } = yield* ServerConfig.ServerConfig;

            const created = yield* bots.create({ displayName: "SelfWrite", persona: "Initial." });
            const seen =
              yield* Queue.unbounded<
                ReadonlyArray<{ readonly displayName: string; readonly persona: string }>
              >();
            const watcherFiber = yield* bots.streamChanges.pipe(
              Stream.runForEach((list) => Queue.offer(seen, list)),
              Effect.forkChild,
            );
            yield* nextSnapshot(seen);

            yield* bots.update({ id: created.id, displayName: "SelfWrite Updated" });
            const updated = yield* nextSnapshot(seen);
            assert.equal(updated[0]?.displayName, "SelfWrite Updated");

            // The next emitted snapshot must come from the external edit, with no duplicate self-write in between.
            const botFile = path.join(botsDir, created.id, "bot.json");
            const diskBot = JSON.parse(yield* fs.readFileString(botFile));
            yield* fs.writeFileString(
              botFile,
              JSON.stringify({ ...diskBot, persona: "Disk Edit." }, null, 2),
            );
            const afterDiskEdit = yield* nextSnapshot(seen);
            assert.equal(afterDiskEdit[0]?.persona, "Disk Edit.");

            yield* Fiber.interrupt(watcherFiber);
          }),
        ),
      ),
    );
  });
});
