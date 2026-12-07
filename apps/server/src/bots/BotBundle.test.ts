import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as BotBundle from "./BotBundle.ts";

const withTempDir = <A, E, R>(body: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* body(yield* fs.makeTempDirectoryScoped({ prefix: "t3code-bot-bundle-" }));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

/** A bundle as `pack` writes one, with any file list and contents. */
const craft = (files: ReadonlyArray<{ path: string; size: number }>, contents: Uint8Array) => {
  const magic = new TextEncoder().encode("T3BOT01\n");
  const header = new TextEncoder().encode(
    JSON.stringify({ files: files.map((file) => ({ ...file, executable: false })) }),
  );
  const out = new Uint8Array(magic.byteLength + 4 + header.byteLength + contents.byteLength);
  out.set(magic, 0);
  new DataView(out.buffer).setUint32(magic.byteLength, header.byteLength);
  out.set(header, magic.byteLength + 4);
  out.set(contents, magic.byteLength + 4 + header.byteLength);
  return out;
};

describe("BotBundle", () => {
  it.effect("carries a bot's files to a new folder, but not its record or links", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const source = path.join(dir, "source");
        yield* fs.makeDirectory(path.join(source, "memories"), { recursive: true });
        yield* fs.makeDirectory(path.join(source, "workspace", "notes"), { recursive: true });
        yield* fs.writeFileString(path.join(source, "bot.json"), "{}");
        yield* fs.writeFileString(path.join(source, "memories", "MEMORY.md"), "- one\n");
        yield* fs.writeFileString(path.join(source, "workspace", "notes", "日记.md"), "你好");
        yield* fs.writeFileString(path.join(source, "workspace", "run.sh"), "#!/bin/sh\n");
        yield* fs.chmod(path.join(source, "workspace", "run.sh"), 0o755);
        yield* fs.symlink("/etc/hosts", path.join(source, "workspace", "hosts"));

        const bundle = yield* BotBundle.pack(source);
        const target = path.join(dir, "target");
        yield* BotBundle.unpack(bundle, target);

        assert.deepEqual((yield* fs.readDirectory(target, { recursive: true })).toSorted(), [
          "memories",
          path.join("memories", "MEMORY.md"),
          "workspace",
          path.join("workspace", "notes"),
          path.join("workspace", "notes", "日记.md"),
          path.join("workspace", "run.sh"),
        ]);
        assert.equal(
          yield* fs.readFileString(path.join(target, "workspace", "notes", "日记.md")),
          "你好",
        );
        const script = yield* fs.stat(path.join(target, "workspace", "run.sh"));
        assert.notEqual(script.mode & 0o111, 0);
      }),
    ),
  );

  it.effect("refuses a folder over the upload limit before reading it", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const big = path.join(dir, "workspace", "big.bin");
        yield* fs.makeDirectory(path.dirname(big), { recursive: true });
        yield* fs.writeFile(big, new Uint8Array());
        yield* fs.truncate(big, BotBundle.MAX_BOT_BUNDLE_BYTES + 1);
        const error = yield* BotBundle.pack(dir).pipe(Effect.flip);
        assert.equal(error.reason, "too_large");
      }),
    ),
  );

  it.effect("writes nothing outside the new folder, whatever the bundle names", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const target = path.join(dir, "target");
        for (const name of ["../escape", "/etc/passwd", "a/./b", "a\\b", "bot.json", ""]) {
          const bytes = new TextEncoder().encode("x");
          const error = yield* BotBundle.unpack(
            craft([{ path: name, size: 1 }], bytes),
            target,
          ).pipe(Effect.flip);
          assert.equal(error.reason, "invalid", name);
        }
        assert.isFalse(yield* fs.exists(path.join(dir, "escape")));
        assert.isFalse(yield* fs.exists(target));
      }),
    ),
  );

  it.effect("refuses a bundle whose sizes do not add up, or that is not a bundle", () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const target = path.join(dir, "target");
        const short = craft([{ path: "a.txt", size: 10 }], new TextEncoder().encode("abc"));
        assert.equal((yield* BotBundle.unpack(short, target).pipe(Effect.flip)).reason, "invalid");
        const other = new TextEncoder().encode("PK\u0003\u0004 not a bot");
        assert.equal((yield* BotBundle.unpack(other, target).pipe(Effect.flip)).reason, "invalid");
      }),
    ),
  );
});
