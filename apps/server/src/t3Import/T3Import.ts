// @effect-diagnostics nodeBuiltinImport:off - Effect's copy cannot clone files or skip sockets.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

import {
  T3_IMPORT_DEFAULT_SOURCE_SEGMENTS,
  T3_IMPORT_REQUEST_FILE,
  T3ImportError,
  T3ImportRequest,
  T3ImportResult,
  type T3ImportRequestOutcome,
  type T3ImportStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { freeBytes } from "../persistence/DatabaseMaintenance.ts";
import * as DatabaseStorage from "../persistence/DatabaseStorage.ts";
import { BUILD_MIGRATION_HEAD, recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import { snapshotDatabase } from "../persistence/initializeV2Database.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";

export class T3ImportFileError extends Schema.TaggedError<T3ImportFileError>()(
  "T3ImportFileError",
  { operation: Schema.Literals(["stage", "publish"]), path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return this.operation === "stage"
      ? `Could not copy ${this.path} from T3 Code. Nothing was replaced.`
      : `Could not move ${this.path} into place. The import finishes at the next start.`;
  }
}

type EntryKind = "sqlite" | "file" | "dir";

/** What an import copies, relative to both state directories. Everything else stays behind. */
const IMPORT_ENTRIES: ReadonlyArray<{
  readonly path: string;
  readonly kind: EntryKind;
  /** Copies only the children it accepts, one by one, so the rest of the destination stays. */
  readonly include?: (name: string) => boolean;
}> = [
  { path: "statev2.sqlite", kind: "sqlite" },
  { path: "settings.json", kind: "file" },
  { path: "keybindings.json", kind: "file" },
  { path: "keybindings-migrations", kind: "file" },
  { path: "client-settings.json", kind: "file" },
  { path: "themes", kind: "dir" },
  { path: "attachments", kind: "dir" },
  { path: "providers", kind: "dir" },
  { path: "browser-artifacts", kind: "dir" },
  // Signing keys keep issued links valid. T3 Connect credentials and replay caches belong to
  // T3 Code's environment id, which this machine does not take.
  {
    path: "secrets",
    kind: "dir",
    include: (name) =>
      /^(?:server-signing-key|asset-access-signing-key|mcp-oauth-signing-key|secret-request-salt|peer-link-[\w-]+)\.bin$/.test(
        name,
      ) || name === "files",
  },
];

/** Shown by the CLI before it asks; the Settings copy says the same. */
export const NOT_IMPORTED = [
  "the environment id: paired devices and linked machines pair again",
  "T3 Connect sign-in and relay credentials",
  "logs, caches, and worktrees (threads keep their worktree paths)",
  "the desktop app's saved connections, which only T3 Code can decrypt",
] as const;

const DATABASE = "statev2.sqlite";
const DATABASE_COMPANIONS = ["-wal", "-shm", "-journal"] as const;
const STAGING_PREFIX = ".t3-import-staging-";
// Room for SQLite's own temporary files while it writes the copy.
const SPACE_MARGIN_BYTES = 256 * 1024 * 1024;

export interface ImportItem {
  readonly path: string;
  readonly kind: EntryKind;
  readonly bytes: number;
}

export interface ImportPlan {
  readonly sourceDir: string;
  readonly stateDir: string;
  readonly items: ReadonlyArray<ImportItem>;
  readonly totalBytes: number;
  /** Whether this machine already has a database, which the import moves to a backup. */
  readonly replacesDatabase: boolean;
}

const ReadyManifest = Schema.Struct({
  sourceDir: Schema.String,
  backupDir: Schema.String,
  items: Schema.Array(Schema.Struct({ path: Schema.String, kind: Schema.String })),
});
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ReadyManifest));
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(ReadyManifest));
const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(T3ImportRequest));
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(T3ImportRequest));
const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(T3ImportResult));
const encodeResult = Schema.encodeEffect(Schema.fromJsonString(T3ImportResult));

const importFiles = (path: Path.Path, stateDir: string) => ({
  request: path.join(stateDir, T3_IMPORT_REQUEST_FILE),
  result: path.join(stateDir, "t3-import-result.json"),
  /** A complete staged copy. Its existence means publishing started or is about to. */
  ready: path.join(stateDir, ".t3-import-ready"),
});

export const defaultSourceDir = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join(yield* HostProcess.HomeDirectory, ...T3_IMPORT_DEFAULT_SOURCE_SEGMENTS);
});

const formatGiB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

const refuse = (reason: string) => new T3ImportError({ reason });

/** Bytes under `target`, not following links. Sockets and pipes are not copied and not counted. */
const diskBytes = (target: string) =>
  Effect.promise(async () => {
    try {
      const info = await NodeFSP.lstat(target);
      if (!info.isDirectory()) return info.isFile() ? info.size : 0;
      let total = 0;
      for (const entry of await NodeFSP.readdir(target, { recursive: true, withFileTypes: true })) {
        if (entry.isFile())
          total += (await NodeFSP.lstat(`${entry.parentPath}/${entry.name}`)).size;
      }
      return total;
    } catch {
      // A missing or unreadable path adds nothing; copying it reports the real error.
      return 0;
    }
  });

/** A read-only handle still creates a WAL database's -wal and -shm. Without a -wal nothing is live, so
 * read it as immutable and leave the source directory untouched. */
const sourceIsQuiet = (databasePath: string) => !NodeFS.existsSync(`${databasePath}-wal`);
const sourceDatabaseLocation = (databasePath: string) => {
  if (!sourceIsQuiet(databasePath)) return databasePath;
  const location = NodeURL.pathToFileURL(databasePath);
  location.search = "immutable=1";
  return location;
};
const databaseFileStamp = (databasePath: string) => {
  const info = NodeFS.statSync(databasePath, { throwIfNoEntry: false });
  return `${sourceIsQuiet(databasePath)}:${info?.size}:${info?.mtimeMs}`;
};

/** Cheap checks for whether `sourceDir` holds a database this build can take. */
const checkSource = Effect.fn("T3Import.checkSource")(function* (
  sourceDir: string,
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const databasePath = path.join(sourceDir, DATABASE);
  if (!(yield* fs.exists(databasePath).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* refuse(`No T3 Code database was found at ${databasePath}.`);
  }
  const real = (target: string) => fs.realPath(target).pipe(Effect.orElseSucceed(() => target));
  if ((yield* real(sourceDir)) === (yield* real(stateDir))) {
    return yield* refuse(`${sourceDir} is this machine's own data directory.`);
  }
  const recorded = recordedMigrations(sourceDatabaseLocation(databasePath));
  if (recorded === null) {
    return yield* refuse(`Could not read the T3 Code database at ${databasePath}.`);
  }
  const newer = recorded.filter(({ id }) => id > BUILD_MIGRATION_HEAD);
  if (newer.length > 0) {
    return yield* refuse(
      `T3 Code's database is newer than this Snow Code supports (migration ${Math.max(...newer.map(({ id }) => id))}, this build knows up to ${BUILD_MIGRATION_HEAD}). Update Snow Code, then import again.`,
    );
  }
});

/** Validates the source and lists what an import copies. Reads the source only. */
export const planImport = Effect.fn("T3Import.planImport")(function* (input: {
  readonly sourceDir: string;
  readonly stateDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { sourceDir, stateDir } = input;
  yield* checkSource(sourceDir, stateDir);
  const items: ImportItem[] = [];
  const add = Effect.fnUntraced(function* (relative: string, kind: EntryKind) {
    const source = path.join(sourceDir, relative);
    const bytes =
      kind === "sqlite"
        ? (yield* diskBytes(source)) + (yield* diskBytes(`${source}-wal`))
        : yield* diskBytes(source);
    items.push({ path: relative, kind, bytes });
  });
  for (const entry of IMPORT_ENTRIES) {
    const source = path.join(sourceDir, entry.path);
    const info = yield* fs.stat(source).pipe(Effect.option);
    if (Option.isNone(info)) continue;
    if (entry.include === undefined) {
      yield* add(entry.path, entry.kind);
      continue;
    }
    for (const name of (yield* fs.readDirectory(source)).filter(entry.include).sort()) {
      const child = yield* fs.stat(path.join(source, name));
      yield* add(path.join(entry.path, name), child.type === "Directory" ? "dir" : "file");
    }
  }
  const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
  yield* fs.makeDirectory(stateDir, { recursive: true });
  const available = yield* freeBytes(stateDir);
  const neededBytes = Math.ceil(totalBytes * 1.1) + SPACE_MARGIN_BYTES;
  if (available < neededBytes) {
    return yield* refuse(
      `Importing needs ${formatGiB(neededBytes)} of free disk space. ${formatGiB(available)} is free.`,
    );
  }
  const plan: ImportPlan = {
    sourceDir,
    stateDir,
    items,
    totalBytes,
    replacesDatabase: yield* fs.exists(path.join(stateDir, DATABASE)),
  };
  return plan;
});

/** Leftover staging from a run whose process is gone; a live one may still be copying. */
const removeAbandonedStaging = Effect.fn("T3Import.removeAbandonedStaging")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const name of yield* fs.readDirectory(stateDir)) {
    const owner = new RegExp(`^${STAGING_PREFIX.replaceAll(".", "\\.")}(\\d+)-`).exec(name);
    if (owner === null || isProcessAlive(Number(owner[1]))) continue;
    yield* fs.remove(path.join(stateDir, name), { recursive: true, force: true });
  }
});

/** Copies every item into a temporary directory, then renames it to the ready directory. */
const stage = Effect.fn("T3Import.stage")(function* (plan: ImportPlan) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = importFiles(path, plan.stateDir);
  const staging = yield* fs.makeTempDirectory({
    directory: plan.stateDir,
    prefix: `${STAGING_PREFIX}${process.pid}-`,
  });
  yield* Effect.gen(function* () {
    for (const item of plan.items) {
      const source = path.join(plan.sourceDir, item.path);
      const target = path.join(staging, "files", item.path);
      const fail = (cause: unknown) =>
        new T3ImportFileError({ operation: "stage", path: item.path, cause });
      yield* fs
        .makeDirectory(path.dirname(target), { recursive: true })
        .pipe(Effect.mapError(fail));
      if (item.kind === "sqlite") {
        const immutable = sourceIsQuiet(source);
        const before = databaseFileStamp(source);
        yield* snapshotDatabase(source, target, { immutable }).pipe(Effect.mapError(fail));
        // An immutable read is only consistent if T3 Code did not start writing meanwhile.
        if (immutable && databaseFileStamp(source) !== before) {
          return yield* refuse("T3 Code changed its database during the copy. Import again.");
        }
        continue;
      }
      yield* Effect.tryPromise({
        try: () =>
          NodeFSP.cp(source, target, {
            recursive: true,
            mode: NodeFS.constants.COPYFILE_FICLONE,
            verbatimSymlinks: true,
            preserveTimestamps: true,
            errorOnExist: true,
            force: false,
            filter: async (from) => {
              const info = await NodeFSP.lstat(from);
              return info.isFile() || info.isDirectory() || info.isSymbolicLink();
            },
          }),
        catch: fail,
      });
    }
    const startedAt = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
    const manifest = yield* encodeManifest({
      sourceDir: plan.sourceDir,
      backupDir: path.join("backups", `t3-import-${startedAt}`),
      items: plan.items.map(({ path: itemPath, kind }) => ({ path: itemPath, kind })),
    }).pipe(Effect.orDie);
    yield* fs.writeFileString(path.join(staging, "manifest.json"), manifest);
    yield* fs.rename(staging, files.ready);
  }).pipe(
    Effect.onError(() => fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
    Effect.catchTags({
      PlatformError: (cause) =>
        Effect.fail(new T3ImportFileError({ operation: "stage", path: staging, cause })),
    }),
  );
});

/**
 * Moves each staged item into place, after moving what it replaces into the backup directory.
 * Every step is a rename that a rerun skips once done, so a crash anywhere converges.
 */
const publishReady = Effect.fn("T3Import.publishReady")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = importFiles(path, stateDir);
  if (!(yield* fs.exists(files.ready))) return Option.none<{ readonly backupDir?: string }>();
  const manifest = yield* fs
    .readFileString(path.join(files.ready, "manifest.json"))
    .pipe(Effect.flatMap(decodeManifest), Effect.orDie);
  let backedUp = false;
  const moveAside = Effect.fnUntraced(function* (relative: string) {
    const current = path.join(stateDir, relative);
    const info = yield* fs.stat(current).pipe(Effect.option);
    if (Option.isNone(info)) return;
    // Startup recreates empty folders such as attachments; there is nothing in them to keep.
    if (info.value.type === "Directory" && (yield* fs.readDirectory(current)).length === 0) {
      return yield* fs.remove(current, { recursive: true });
    }
    let target = path.join(stateDir, manifest.backupDir, relative);
    for (let n = 1; yield* fs.exists(target); n++) {
      target = path.join(stateDir, manifest.backupDir, `${relative}.${n}`);
    }
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.rename(current, target);
    backedUp = true;
  });
  for (const item of manifest.items) {
    const staged = path.join(files.ready, "files", item.path);
    if (!(yield* fs.exists(staged))) continue;
    yield* Effect.gen(function* () {
      // The old WAL would be replayed into the new database, so it leaves with the old file.
      const suffixes = item.kind === "sqlite" ? ["", ...DATABASE_COMPANIONS] : [""];
      for (const suffix of suffixes) yield* moveAside(`${item.path}${suffix}`);
      yield* fs.makeDirectory(path.dirname(path.join(stateDir, item.path)), { recursive: true });
      yield* fs.rename(staged, path.join(stateDir, item.path));
    }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(new T3ImportFileError({ operation: "publish", path: item.path, cause })),
      }),
    );
  }
  yield* fs
    .remove(files.ready, { recursive: true, force: true })
    .pipe(Effect.catchTags({ PlatformError: () => Effect.void }));
  const backupExists = yield* fs.exists(path.join(stateDir, manifest.backupDir));
  return Option.some(backedUp || backupExists ? { backupDir: manifest.backupDir } : {});
});

/**
 * Copies T3 Code's data into `stateDir`. The caller holds the server ownership lock, so no
 * server has the destination open. Reruns finish a publish an earlier run left midway.
 */
export const runImport = Effect.fn("T3Import.runImport")(function* (input: {
  readonly sourceDir: string;
  readonly stateDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(input.stateDir, { recursive: true });
  yield* removeAbandonedStaging(input.stateDir);
  yield* publishReady(input.stateDir);
  const plan = yield* planImport(input);
  yield* stage(plan);
  const published = yield* publishReady(input.stateDir);
  return { plan, backupDir: Option.getOrUndefined(published)?.backupDir };
});

const writeResult = Effect.fn("T3Import.writeResult")(function* (
  stateDir: string,
  result: Omit<T3ImportResult, "finishedAt">,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const encoded = yield* encodeResult({
    ...result,
    finishedAt: yield* Clock.currentTimeMillis,
  }).pipe(Effect.orDie);
  yield* fs.writeFileString(importFiles(path, stateDir).result, encoded);
});

/** Runs the import and records how it ended for Settings to show. */
export const runAndRecordImport = Effect.fn("T3Import.runAndRecordImport")(function* (input: {
  readonly sourceDir: string;
  readonly stateDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* runImport(input).pipe(
    Effect.tap(({ backupDir }) =>
      writeResult(input.stateDir, {
        sourceDir: input.sourceDir,
        ...(backupDir === undefined ? {} : { backupDir }),
      }),
    ),
    // A request made before this run would import again at the next start.
    Effect.tap(() => fs.remove(importFiles(path, input.stateDir).request, { force: true })),
    Effect.tapError((error) =>
      writeResult(input.stateDir, { sourceDir: input.sourceDir, failure: error.message }),
    ),
  );
});

/**
 * Applies an import that Settings or the desktop app requested. The server calls this once it
 * owns the state directory and before anything opens the database. Never fails startup.
 */
export const applyPendingImport = Effect.fn("T3Import.applyPendingImport")(
  function* (stateDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const files = importFiles(path, stateDir);
    const finished = yield* publishReady(stateDir);
    if (Option.isSome(finished)) yield* Effect.logInfo("Finished an interrupted T3 Code import");
    const raw = yield* fs.readFileString(files.request).pipe(Effect.option);
    if (Option.isNone(raw)) return;
    const request = yield* decodeRequest(raw.value).pipe(Effect.option);
    if (Option.isSome(request)) {
      yield* Effect.logInfo("Importing T3 Code data. This can take a few minutes.", {
        sourceDir: request.value.sourceDir,
      });
      yield* runAndRecordImport({ sourceDir: request.value.sourceDir, stateDir }).pipe(
        Effect.tap(() => Effect.logInfo("Imported T3 Code data")),
        Effect.catch((error) => Effect.logWarning("T3 Code import failed", { error })),
      );
    }
    // One attempt per request; a process killed before this line retries at its next start.
    yield* fs.remove(files.request, { force: true });
  },
  Effect.catchCauseIf(
    (cause) => !Cause.hasInterruptsOnly(cause),
    (cause) => Effect.logWarning("T3 Code import failed", { cause }),
  ),
);

export class T3Import extends Context.Service<
  T3Import,
  {
    readonly status: Effect.Effect<T3ImportStatus>;
    /** Validates the default source, records the request, and restarts a supervised server. */
    readonly request: Effect.Effect<T3ImportRequestOutcome, T3ImportError>;
  }
>()("t3/t3Import/T3Import") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const restart = yield* DatabaseStorage.ServerRestart;
  const sourceDir = yield* defaultSourceDir;
  const files = importFiles(path, config.stateDir);
  const provide = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const status = Effect.gen(function* () {
    const check = yield* provide(checkSource(sourceDir, config.stateDir)).pipe(
      Effect.flip,
      Effect.option,
    );
    const sourceFound = yield* fs
      .exists(path.join(sourceDir, DATABASE))
      .pipe(Effect.orElseSucceed(() => false));
    const lastResult = yield* fs
      .readFileString(files.result)
      .pipe(Effect.flatMap(decodeResult), Effect.option);
    const result: T3ImportStatus = {
      sourceDir,
      sourceFound,
      ...(sourceFound && Option.isSome(check) ? { blockedReason: check.value.reason } : {}),
      pending: yield* fs.exists(files.request).pipe(Effect.orElseSucceed(() => false)),
      canRestart: restart !== null,
      ...(Option.isSome(lastResult) ? { lastResult: lastResult.value } : {}),
    };
    return result;
  }).pipe(Effect.withSpan("T3Import.status"));

  const request = Effect.gen(function* () {
    yield* provide(planImport({ sourceDir, stateDir: config.stateDir }));
    const encoded = yield* encodeRequest({ sourceDir }).pipe(Effect.orDie);
    // One step: a request interrupted between them would import on some unrelated later start.
    yield* Effect.uninterruptible(
      fs.remove(files.result, { force: true }).pipe(
        Effect.andThen(fs.writeFileString(files.request, encoded)),
        // Reply before stopping: the restart closes this connection.
        Effect.andThen(
          restart === null
            ? Effect.void
            : restart.pipe(Effect.delay("500 millis"), Effect.forkDetach),
        ),
      ),
    );
    if (restart !== null) yield* Effect.logInfo("Restarting to import T3 Code data");
    const outcome: T3ImportRequestOutcome = { restarting: restart !== null };
    return outcome;
  }).pipe(
    Effect.catchTags({
      DiskSpaceCheckError: () => Effect.fail(refuse("Could not check free disk space. Try again.")),
      PlatformError: () => Effect.fail(refuse("Could not record the import request. Try again.")),
    }),
    Effect.withSpan("T3Import.request"),
  );

  return T3Import.of({ status, request });
});

export const layer = Layer.effect(T3Import, make);
