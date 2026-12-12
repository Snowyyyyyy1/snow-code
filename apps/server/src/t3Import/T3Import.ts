// oxlint-disable effecttsgo/node-builtin-import -- Effect's copy cannot clone files or skip sockets.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import {
  T3_IMPORT_DEFAULT_SOURCE_SEGMENTS,
  T3_IMPORT_READY_DIR,
  T3_IMPORT_REQUEST_FILE,
  T3_IMPORT_RESULT_FILE,
  T3ImportError,
  T3ImportPaused,
  T3ImportRequest,
  T3ImportResult,
  type T3ImportRequestOutcome,
  type T3ImportStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import { T3_IMPORT_FINISHED_MESSAGE, T3_IMPORT_STARTED_MESSAGE } from "@t3tools/shared/t3ImportLog";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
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

export class T3ImportIncompleteError extends Schema.TaggedError<T3ImportIncompleteError>()(
  "T3ImportIncompleteError",
  {
    path: Schema.String,
    backupDir: Schema.String,
    readyDir: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Snow Code moved ${this.path} to ${this.backupDir} but could not move T3 Code's copy into place from ${this.readyDir}, so it does not start on incomplete data. Fix the cause, then start Snow Code again to finish the import.`;
  }
}

type EntryKind = "sqlite" | "file" | "dir";

// T3 Connect credentials and replay caches belong to T3 Code's environment id, which this machine
// does not take. Every other secret is referenced by settings or a store and comes along.
const isEnvironmentBoundSecret = (name: string) =>
  /^(?:cloud-|dpop-proof-)/.test(name) || /-(?:jti|nonce)-/.test(name);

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
  { path: "secrets", kind: "dir", include: (name) => !isEnvironmentBoundSecret(name) },
];

/** Shown by the CLI before it asks; the Settings copy says the same. */
export const NOT_IMPORTED = [
  "the environment id: paired devices and linked machines pair again",
  "T3 Connect sign-in and relay credentials",
  "logs, caches, and worktrees (threads keep their worktree paths)",
  "the desktop app's saved connections, which only T3 Code can decrypt",
] as const;

const DATABASE = "statev2.sqlite";
const SETTINGS = "settings.json";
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
  paused: Schema.optionalKey(T3ImportPaused),
});
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ReadyManifest));
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(ReadyManifest));
const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(T3ImportRequest));
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(T3ImportRequest));
const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(T3ImportResult));
const encodeResult = Schema.encodeEffect(Schema.fromJsonString(T3ImportResult));
const decodeSettings = Schema.decodeUnknownOption(fromLenientJson(Schema.Unknown));
const encodeSettings = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

const importFiles = (path: Path.Path, stateDir: string) => ({
  request: path.join(stateDir, T3_IMPORT_REQUEST_FILE),
  result: path.join(stateDir, T3_IMPORT_RESULT_FILE),
  /** A complete staged copy. Its existence means publishing started or is about to. */
  ready: path.join(stateDir, T3_IMPORT_READY_DIR),
});

export const defaultSourceDir = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join(yield* HostProcess.HomeDirectory, ...T3_IMPORT_DEFAULT_SOURCE_SEGMENTS);
});

const formatGiB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

const refuse = (reason: string) => new T3ImportError({ reason });

/** Bytes under `target`, not following links below it. An entry that vanishes or cannot be read
 * adds nothing; copying it reports the real error. Sockets and pipes are not copied and not counted. */
const diskBytes = (target: string, options: { readonly followLink?: boolean } = {}) =>
  Effect.promise(() => {
    const walk = async (entry: string, follow: boolean): Promise<number> => {
      const info = await (follow ? NodeFSP.stat(entry) : NodeFSP.lstat(entry)).catch(
        () => undefined,
      );
      if (info?.isFile()) return info.size;
      if (!info?.isDirectory()) return 0;
      let total = 0;
      for (const name of await NodeFSP.readdir(entry).catch((): string[] => [])) {
        total += await walk(NodePath.join(entry, name), false);
      }
      return total;
    };
    return walk(target, options.followLink === true);
  });

const realPath = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => target));
});

/** One look at a database and its journals. SQLite keeps a linked database's journals beside the file
 * the link resolves to, so pass the resolved path. Without a -wal or -journal nothing is writing. */
const databaseStamp = (databaseFile: string) => {
  const files = ["", "-wal", "-journal"].map((suffix) =>
    NodeFS.statSync(`${databaseFile}${suffix}`, { throwIfNoEntry: false }),
  );
  return {
    quiet: files[1] === undefined && files[2] === undefined,
    key: files.map((info) => `${info?.size}:${info?.mtimeMs}`).join("|"),
  };
};

/** A read-only handle still creates a WAL database's -wal and -shm; an immutable one leaves the
 * source directory untouched, and is only consistent while nothing writes. */
const databaseLocation = (databaseFile: string, immutable: boolean) => {
  if (!immutable) return databaseFile;
  const location = NodeURL.pathToFileURL(databaseFile);
  location.search = "immutable=1";
  return location;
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
  if ((yield* realPath(sourceDir)) === (yield* realPath(stateDir))) {
    return yield* refuse(`${sourceDir} is this machine's own data directory.`);
  }
  const databaseFile = yield* realPath(databasePath);
  const recorded = recordedMigrations(
    databaseLocation(databaseFile, databaseStamp(databaseFile).quiet),
  );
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

/** Free space is measured before the user confirms, when the state directory may not exist yet. */
const nearestExistingDirectory = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = target;
  while (
    !(yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false))) &&
    path.dirname(current) !== current
  ) {
    current = path.dirname(current);
  }
  return current;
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
        ? (yield* diskBytes(source, { followLink: true })) +
          (yield* diskBytes(`${yield* realPath(source)}-wal`))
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
      // A dangling link has nothing to copy.
      const child = yield* fs.stat(path.join(source, name)).pipe(Effect.option);
      if (Option.isNone(child)) continue;
      yield* add(path.join(entry.path, name), child.value.type === "Directory" ? "dir" : "file");
    }
  }
  const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
  const available = yield* freeBytes(yield* nearestExistingDirectory(stateDir));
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

/** Snapshots the source database. A changed stamp after an immutable read means something wrote
 * meanwhile, so it reads again; a writer's -wal then makes that a normal read-only handle. */
const copyDatabase = Effect.fnUntraced(function* (source: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  const databaseFile = yield* realPath(source);
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = databaseStamp(databaseFile);
    yield* fs.remove(target, { force: true });
    yield* snapshotDatabase(databaseFile, target, { immutable: before.quiet });
    if (!before.quiet || databaseStamp(databaseFile).key === before.key) return;
  }
  return yield* refuse("T3 Code changed its database during the copy. Import again.");
});

/** Pauses every scheduled task the way pausing one in Settings does. Returns how many were running. */
const pauseScheduledTasks = (databaseFile: string, updatedAt: string) => {
  const db = new NodeSqlite.DatabaseSync(databaseFile);
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_tasks'")
      .get();
    if (hasTable === undefined) return 0;
    const paused = db
      .prepare(
        "UPDATE scheduled_tasks SET enabled = 0, next_run_at = NULL, updated_at = ? WHERE enabled <> 0",
      )
      .run(updatedAt);
    return Number(paused.changes);
  } finally {
    db.close();
  }
};

const SETTLED_DELIVERY_STATES = "('acknowledged', 'delivered', 'disposed')";

/**
 * Removes every wake that would start a turn at Snow Code's first start. Startup reads projection
 * rows, not the event log, and its recovery ends unfinished runs without starting any once nothing
 * is left to wake. Delegated results are disposed as the server's own dispose does. Returns how
 * many wakes it removed.
 */
const settleThreadWakes = (databaseFile: string, updatedAt: string) => {
  const db = new NodeSqlite.DatabaseSync(databaseFile);
  const hasTable = (name: string) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    undefined;
  const run = (statement: string, ...values: Array<string>) =>
    Number(db.prepare(statement).run(...values).changes);
  try {
    db.exec("BEGIN");
    let wakes = 0;
    if (hasTable("orchestration_v2_projection_subagents")) {
      wakes += run(
        `UPDATE orchestration_v2_projection_subagents
         SET completion_delivery_state = 'disposed', updated_at = ?1,
           payload_json = json_set(payload_json,
             '$.completionDelivery', json('{"state":"disposed","observedByRunId":null}'),
             '$.updatedAt', ?1)
         WHERE origin = 'app_owned'
           AND COALESCE(completion_delivery_state, '') NOT IN ${SETTLED_DELIVERY_STATES}`,
        updatedAt,
      );
    }
    if (hasTable("orchestration_v2_projection_runs")) {
      wakes += Number(
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs
             WHERE json_valid(payload_json)
               AND json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'`,
          )
          .get()?.count ?? 0,
      );
      run(
        `UPDATE orchestration_v2_projection_runs
         SET payload_json = json_set(payload_json,
           '$.delegatedCompletion.disposition', 'disposed',
           '$.delegatedCompletion.delivery', json('null'))
         WHERE json_valid(payload_json)
           AND (json_extract(payload_json, '$.delegatedCompletion.disposition') = 'open'
             OR json_type(payload_json, '$.delegatedCompletion.delivery') = 'object')`,
      );
    }
    // Startup requeues a steer the agent had not read, which starts a turn.
    if (hasTable("orchestration_v2_projection_turn_items")) {
      wakes += run(
        `UPDATE orchestration_v2_projection_turn_items
         SET status = 'cancelled', updated_at = ?1,
           payload_json = json_set(payload_json,
             '$.status', 'cancelled', '$.completedAt', ?1, '$.updatedAt', ?1)
         WHERE type = 'user_message' AND status = 'pending' AND json_valid(payload_json)
           AND json_extract(payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')`,
        updatedAt,
      );
    }
    if (hasTable("orchestration_v2_projection_threads")) {
      wakes += run(
        `UPDATE orchestration_v2_projection_threads
         SET payload_json = json_set(payload_json, '$.limitRecovery.autoResume', json('false'))
         WHERE json_valid(payload_json)
           AND json_extract(payload_json, '$.limitRecovery.autoResume') = 1`,
      );
    }
    db.exec("COMMIT");
    return wakes;
  } catch (cause) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw cause;
  } finally {
    db.close();
  }
};

/** Turns Continue threads after restarts off globally, where it defaults to on, and drops project
 * overrides that turn it on. Returns whether it was on anywhere. */
const withoutRestartContinuation = (settings: Record<string, unknown>) => {
  let wasOn = settings.continueThreadsAfterServerUpdate !== false;
  const overrides = settings.projectSettingsOverrides;
  const projectSettingsOverrides = Predicate.isObject(overrides)
    ? Object.fromEntries(
        Object.entries(overrides).map(([projectId, override]) => {
          if (!Predicate.isObject(override) || override.continueThreadsAfterServerUpdate !== true) {
            return [projectId, override];
          }
          wasOn = true;
          const { continueThreadsAfterServerUpdate: _, ...rest } = override;
          return [projectId, rest];
        }),
      )
    : overrides;
  return {
    wasOn,
    settings: {
      ...settings,
      continueThreadsAfterServerUpdate: false,
      ...(projectSettingsOverrides === undefined ? {} : { projectSettingsOverrides }),
    },
  };
};

/**
 * Leaves nothing from T3 Code to run on its own at Snow Code's first start. Edits only the staged
 * copy, so a published import is never live. Without staged settings it edits a copy of this
 * machine's, which then replace them. Returns what it turned off and whether it staged settings.
 */
const pauseAutomation = Effect.fnUntraced(function* (stateDir: string, stagedFiles: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const updatedAt = DateTime.formatIso(yield* DateTime.now);
  const { scheduledTasks, threadWakes } = yield* Effect.try({
    try: () => {
      const databaseFile = path.join(stagedFiles, DATABASE);
      return {
        scheduledTasks: pauseScheduledTasks(databaseFile, updatedAt),
        threadWakes: settleThreadWakes(databaseFile, updatedAt),
      };
    },
    catch: (cause) => new T3ImportFileError({ operation: "stage", path: DATABASE, cause }),
  });
  const staged = path.join(stagedFiles, SETTINGS);
  const settingsStaged = yield* fs.exists(staged);
  const current = settingsStaged ? staged : path.join(stateDir, SETTINGS);
  const raw = (yield* fs.exists(current)) ? yield* fs.readFileString(current) : "{}";
  const parsed = Option.filter(decodeSettings(raw), Predicate.isObject);
  // The server reads unreadable settings with continuing threads off, so they stay as they are.
  if (Option.isNone(parsed)) {
    const paused: T3ImportPaused = { scheduledTasks, restartContinuation: false, threadWakes };
    return { paused, addedSettings: false };
  }
  const { wasOn, settings } = withoutRestartContinuation(parsed.value);
  const autoResumeOnLimit = parsed.value.autoResumeLimitedThreads === true;
  yield* fs.writeFileString(
    staged,
    `${yield* encodeSettings(autoResumeOnLimit ? { ...settings, autoResumeLimitedThreads: false } : settings).pipe(Effect.orDie)}\n`,
  );
  const paused: T3ImportPaused = {
    scheduledTasks,
    restartContinuation: wasOn,
    threadWakes,
    autoResumeOnLimit,
  };
  return { paused, addedSettings: !settingsStaged };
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
  const sourceRoots = [path.resolve(plan.sourceDir), yield* realPath(plan.sourceDir)];
  const isInSource = (target: string) =>
    sourceRoots.some((root) => target === root || target.startsWith(`${root}${path.sep}`));
  // Snow Code would write through such a link into T3 Code's directory. Resolved from where it lands.
  const linksIntoSource = async (link: string, staged: string) => {
    const landed = path.join(plan.stateDir, path.relative(path.join(staging, "files"), staged));
    const target = path.resolve(path.dirname(landed), await NodeFSP.readlink(link));
    return isInSource(target) || isInSource(await NodeFSP.realpath(target).catch(() => target));
  };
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
        yield* copyDatabase(source, target).pipe(
          Effect.catchTags({ DatabaseSnapshotError: (cause) => Effect.fail(fail(cause)) }),
        );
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
            filter: async (from, to) => {
              const info = await NodeFSP.lstat(from);
              if (info.isSymbolicLink()) return !(await linksIntoSource(from, to));
              return info.isFile() || info.isDirectory();
            },
          }),
        catch: fail,
      });
    }
    const { paused, addedSettings } = yield* pauseAutomation(
      plan.stateDir,
      path.join(staging, "files"),
    );
    const items = plan.items.map(({ path: itemPath, kind }) => ({ path: itemPath, kind }));
    if (addedSettings) items.push({ path: SETTINGS, kind: "file" });
    const startedAt = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
    const manifest = yield* encodeManifest({
      sourceDir: plan.sourceDir,
      backupDir: path.join("backups", `t3-import-${startedAt}`),
      items,
      paused,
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

/** Removes the ready directory with one rename, so a crash never leaves it half deleted. */
const discardReady = Effect.fnUntraced(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const trash = path.join(
    stateDir,
    `${STAGING_PREFIX}${process.pid}-done-${yield* Clock.currentTimeMillis}`,
  );
  yield* fs.rename(importFiles(path, stateDir).ready, trash);
  // A leftover goes with the next import's sweep of abandoned staging.
  yield* fs.remove(trash, { recursive: true, force: true }).pipe(Effect.ignore);
});

type PublishOutcome =
  | { readonly _tag: "Nothing" }
  /** A ready directory without a readable manifest, now discarded. */
  | { readonly _tag: "Abandoned" }
  | {
      readonly _tag: "Published";
      readonly sourceDir: string;
      readonly backupDir?: string;
      readonly paused?: T3ImportPaused;
    };

/**
 * Moves each staged item into place, after moving what it replaces into the backup directory.
 * Every step is a rename that a rerun skips once done, so a crash anywhere converges.
 */
const publishReady = Effect.fn("T3Import.publishReady")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = importFiles(path, stateDir);
  const outcome = (value: PublishOutcome) => value;
  if (!(yield* fs.exists(files.ready))) return outcome({ _tag: "Nothing" });
  const manifest = yield* fs
    .readFileString(path.join(files.ready, "manifest.json"))
    .pipe(Effect.flatMap(decodeManifest), Effect.option);
  if (Option.isNone(manifest)) {
    yield* discardReady(stateDir).pipe(Effect.ignore({ log: true }));
    return outcome({ _tag: "Abandoned" });
  }
  const backupRoot = path.join(stateDir, manifest.value.backupDir);
  let backedUp = false;
  for (const item of manifest.value.items) {
    let movedAside = false;
    yield* Effect.gen(function* () {
      const staged = path.join(files.ready, "files", item.path);
      if (!(yield* fs.exists(staged))) return;
      // The old WAL would be replayed into the new database, so the whole set leaves together.
      const present: string[] = [];
      for (const suffix of item.kind === "sqlite" ? ["", ...DATABASE_COMPANIONS] : [""]) {
        const current = path.join(stateDir, `${item.path}${suffix}`);
        const info = yield* fs.stat(current).pipe(Effect.option);
        if (Option.isNone(info)) continue;
        // Startup recreates empty folders such as attachments; there is nothing in them to keep.
        if (info.value.type === "Directory" && (yield* fs.readDirectory(current)).length === 0) {
          yield* fs.remove(current, { recursive: true });
        } else {
          present.push(suffix);
        }
      }
      const taken = (base: string) =>
        Effect.forEach(present, (suffix) =>
          fs.exists(path.join(backupRoot, `${base}${suffix}`)),
        ).pipe(Effect.map((found) => found.includes(true)));
      let base = item.path;
      for (let n = 1; yield* taken(base); n++) base = `${item.path}.${n}`;
      for (const suffix of present) {
        const target = path.join(backupRoot, `${base}${suffix}`);
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.rename(path.join(stateDir, `${item.path}${suffix}`), target);
        movedAside = true;
        backedUp = true;
      }
      yield* fs.makeDirectory(path.dirname(path.join(stateDir, item.path)), { recursive: true });
      yield* fs.rename(staged, path.join(stateDir, item.path));
    }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(
            movedAside
              ? new T3ImportIncompleteError({
                  path: item.path,
                  backupDir: backupRoot,
                  readyDir: files.ready,
                  cause,
                })
              : new T3ImportFileError({ operation: "publish", path: item.path, cause }),
          ),
      }),
    );
  }
  // Left in place, the next start finds every item published and discards it then.
  yield* discardReady(stateDir).pipe(Effect.ignore({ log: true }));
  const backupExists = yield* fs.exists(backupRoot).pipe(Effect.orElseSucceed(() => false));
  return outcome({
    _tag: "Published",
    sourceDir: manifest.value.sourceDir,
    ...(backedUp || backupExists ? { backupDir: manifest.value.backupDir } : {}),
    ...(manifest.value.paused === undefined ? {} : { paused: manifest.value.paused }),
  });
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
  return published._tag === "Published"
    ? { plan, backupDir: published.backupDir, paused: published.paused }
    : { plan, backupDir: undefined, paused: undefined };
});

const writeResult = Effect.fn("T3Import.writeResult")(function* (
  stateDir: string,
  result: Omit<T3ImportResult, "finishedAt">,
) {
  const path = yield* Path.Path;
  const encoded = yield* encodeResult({
    ...result,
    finishedAt: yield* Clock.currentTimeMillis,
  }).pipe(Effect.orDie);
  yield* writeFileStringAtomically({
    filePath: importFiles(path, stateDir).result,
    contents: encoded,
  });
});

const recordSuccess = (
  stateDir: string,
  done: {
    readonly sourceDir: string;
    readonly backupDir?: string | undefined;
    readonly paused?: T3ImportPaused | undefined;
  },
) =>
  writeResult(stateDir, {
    sourceDir: done.sourceDir,
    ...(done.backupDir === undefined ? {} : { backupDir: done.backupDir }),
    ...(done.paused === undefined ? {} : { paused: done.paused }),
  });

const recordFailure = (stateDir: string, sourceDir: string, error: { readonly message: string }) =>
  writeResult(stateDir, { sourceDir, failure: error.message }).pipe(Effect.ignore({ log: true }));

/** Runs the import and records how it ended for Settings to show. */
export const runAndRecordImport = Effect.fn("T3Import.runAndRecordImport")(function* (input: {
  readonly sourceDir: string;
  readonly stateDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* runImport(input).pipe(
    Effect.tap((done) => recordSuccess(input.stateDir, { ...done, sourceDir: input.sourceDir })),
    // A request made before this run would import again at the next start.
    Effect.tap(() => fs.remove(importFiles(path, input.stateDir).request, { force: true })),
    Effect.tapError((error) => recordFailure(input.stateDir, input.sourceDir, error)),
  );
});

/**
 * Applies an import that Settings or the desktop app requested, or finishes one a crash interrupted.
 * The server calls this once it owns the state directory and before anything opens the database.
 * Only a publish that moved data aside without replacing it fails startup; the next start finishes it.
 */
export const applyPendingImport = Effect.fn("T3Import.applyPendingImport")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = importFiles(path, stateDir);
  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  if (!(yield* exists(files.request)) && !(yield* exists(files.ready))) return;
  const request = yield* fs
    .readFileString(files.request)
    .pipe(Effect.flatMap(decodeRequest), Effect.option);
  const sourceDir = Option.isSome(request) ? request.value.sourceDir : yield* defaultSourceDir;
  yield* Effect.logInfo(T3_IMPORT_STARTED_MESSAGE, { sourceDir });
  yield* Effect.gen(function* () {
    yield* removeAbandonedStaging(stateDir);
    // A ready copy is what its request staged, so publishing it completes that request.
    const published = yield* publishReady(stateDir);
    if (published._tag === "Published") return published;
    if (Option.isSome(request)) {
      const { backupDir, paused } = yield* runImport({ sourceDir, stateDir });
      return { sourceDir, backupDir, paused };
    }
    if (published._tag === "Abandoned") {
      return yield* refuse(
        "An earlier import stopped before it finished copying. Nothing was replaced. Import again.",
      );
    }
    return undefined;
  }).pipe(
    Effect.tap((done) =>
      done === undefined
        ? Effect.void
        : recordSuccess(stateDir, done).pipe(
            Effect.andThen(Effect.logInfo("Imported T3 Code data")),
          ),
    ),
    Effect.tapError((error) => recordFailure(stateDir, sourceDir, error)),
    Effect.catchIf(
      (error) => error._tag !== "T3ImportIncompleteError",
      (error) => Effect.logWarning("T3 Code import failed", { error }),
    ),
    Effect.catchDefect((defect) => Effect.logWarning("T3 Code import failed", { defect })),
    Effect.ensuring(Effect.logInfo(T3_IMPORT_FINISHED_MESSAGE)),
  );
  // One attempt per request; a process killed before this line retries at its next start.
  yield* fs.remove(files.request, { force: true }).pipe(Effect.ignore({ log: true }));
});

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
        Effect.andThen(
          provide(writeFileStringAtomically({ filePath: files.request, contents: encoded })),
        ),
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
