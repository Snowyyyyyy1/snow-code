import { BotId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as BotStore from "./BotStore.ts";

const UNKNOWN_BOT = BotId.make("00000000-0000-4000-8000-000000000000");

const storeLayer = (baseDir: string) =>
  BotStore.layer.pipe(Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)));

/** Runs `body` against a store over `baseDir`, so a second call reloads the same files. */
const withStore = <A, E>(
  baseDir: string,
  body: Effect.Effect<A, E, BotStore.BotStore | ServerConfig.ServerConfig>,
) => body.pipe(Effect.provide(storeLayer(baseDir)));

const withTempDir = <A, E, R>(body: (baseDir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-bots-" });
    return yield* body(baseDir);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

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
});
