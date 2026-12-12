// oxlint-disable effecttsgo/node-builtin-import -- builds a throwaway T3 Code home on the real filesystem.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { T3_IMPORT_REQUEST_FILE } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { BUILD_MIGRATION_HEAD } from "../persistence/databaseMigrationHead.ts";
import { applyPendingImport, runAndRecordImport, runImport } from "./T3Import.ts";

const write = (root: string, relative: string, content: string) => {
  const target = NodePath.join(root, relative);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, content);
};

const makeDatabase = (
  path: string,
  input: { readonly migration: number; readonly label: string },
) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    // As in T3 Code: incremental auto_vacuum, WAL journal.
    db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
    db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)").run(input.migration, "fixture");
    db.exec("CREATE TABLE fixture (label TEXT)");
    db.prepare("INSERT INTO fixture VALUES (?)").run(input.label);
  } finally {
    db.close();
  }
};

const readLabel = (path: string) => {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT label FROM fixture").get()?.label;
  } finally {
    db.close();
  }
};

/** The columns of T3 Code's scheduled_tasks that pausing a task touches. */
const addScheduledTasks = (path: string, tasks: Record<string, boolean>) => {
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    db.exec(
      "CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, next_run_at TEXT, updated_at TEXT NOT NULL)",
    );
    for (const [id, enabled] of Object.entries(tasks)) {
      db.prepare("INSERT INTO scheduled_tasks VALUES (?, ?, ?, ?)").run(
        id,
        enabled ? 1 : 0,
        enabled ? "2030-01-01T00:00:00.000Z" : null,
        "2026-01-01T00:00:00.000Z",
      );
    }
  } finally {
    db.close();
  }
};

const readScheduledTasks = (path: string) => {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare("SELECT task_id, enabled, next_run_at FROM scheduled_tasks ORDER BY task_id")
      .all()
      .map((row) => ({ id: row.task_id, enabled: row.enabled, nextRunAt: row.next_run_at }));
  } finally {
    db.close();
  }
};

/** Threads that failed at a usage limit, with auto-resume armed or not. */
const addLimitRecoveries = (path: string, threads: Record<string, boolean>) => {
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, payload_json TEXT)");
    for (const [id, autoResume] of Object.entries(threads)) {
      db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)").run(
        id,
        JSON.stringify({ id, limitRecovery: { runId: `run:${id}`, autoResume } }),
      );
    }
  } finally {
    db.close();
  }
};

const readLimitRecoveries = (path: string) => {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    return Object.fromEntries(
      db
        .prepare("SELECT thread_id, payload_json FROM orchestration_v2_projection_threads")
        .all()
        .map((row) => [
          row.thread_id,
          JSON.parse(String(row.payload_json)).limitRecovery.autoResume,
        ]),
    );
  } finally {
    db.close();
  }
};

const readJson = (path: string) => JSON.parse(NodeFS.readFileSync(path, "utf8"));

/** Secrets settings.json and the stores refer to, which the import must bring along. */
const IMPORTED_SECRETS = [
  "server-signing-key",
  "asset-access-signing-key",
  "mcp-oauth-signing-key",
  "secret-request-salt",
  "peer-link-abc123",
  "guest-share-signing-key",
  "provider-config-codex-api-key",
  "provider-env-claude-ANTHROPIC_API_KEY",
  "source-control-github-token",
  "usage-limit-source-cursor",
  "text-generator-openai",
  "device-host-mac-mini",
  "simlock-device-host-lab",
  "voice-cloud-key",
  "mcp-env-linear-TOKEN",
  "mcp-project-abc-TOKEN",
  "issue-tracker-linear",
  "provider-auth-codex",
];
/** T3 Connect credentials and replay caches, which belong to T3 Code's environment id. */
const SKIPPED_SECRETS = [
  "cloud-relay-url",
  "cloud-link-ed25519-private-key",
  "cloud-mint-jti-1234",
  "cloud-health-nonce-5678",
  "dpop-proof-xyz",
  "relay-nonce-abc",
  "session-jti-def",
];

/** A T3 Code state directory with everything an import takes and everything it leaves. */
const makeSource = (root: string, migration = 1) => {
  makeDatabase(NodePath.join(root, "statev2.sqlite"), { migration, label: "from T3 Code" });
  write(root, "settings.json", '{"source":"t3"}');
  write(root, "keybindings.json", "[]");
  write(root, "keybindings-migrations", "composer.send");
  write(root, "client-settings.json", "{}");
  write(root, "themes/dusk.json", "{}");
  write(root, "attachments/a.png", "png");
  write(root, "providers/antigravity/home/config.json", "{}");
  write(root, "browser-artifacts/shot.png", "png");
  for (const name of [...IMPORTED_SECRETS, ...SKIPPED_SECRETS]) {
    write(root, `secrets/${name}.bin`, `t3 ${name}`);
  }
  write(root, "secrets/files/token", "file secret");
  write(root, "environment-id", "t3-environment");
  write(root, "anonymous-id", "t3-anonymous");
  write(root, "server-runtime.json", "{}");
  write(root, "logs/server.log", "log");
  write(root, "clerk/session", "clerk");
  write(root, "relay-clients/client", "relay");
  write(root, "connection-catalog.json", '{"encryptedCatalog":"djEw"}');
  write(root, "desktop-last-started-version", "1.0.0");
};

/** Path, size, mode, mtime, and content hash of every entry, to prove the source never changes. */
const fingerprint = (root: string) =>
  NodeFS.readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const full = NodePath.join(entry.parentPath, entry.name);
      // Every reader of a WAL database, read-only ones included, takes its read lock in -shm.
      if (entry.name.endsWith("-shm")) return NodePath.relative(root, full);
      const info = NodeFS.lstatSync(full);
      const hash = info.isFile()
        ? NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(full)).digest("hex")
        : "";
      return `${NodePath.relative(root, full)} ${info.size} ${info.mode} ${info.mtimeMs} ${hash}`;
    })
    .sort();

const withDirectories = <A, E, R>(
  body: (input: {
    readonly sourceDir: string;
    readonly stateDir: string;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-import-"))),
    (root) =>
      body({
        sourceDir: NodePath.join(root, "t3", "userdata"),
        stateDir: NodePath.join(root, "snw", "userdata"),
      }),
    (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
  );

const readResult = (stateDir: string) =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(stateDir, "t3-import-result.json"), "utf8"));

/** A staged copy as a run killed between staging and publishing leaves it. */
const writeReady = (stateDir: string, sourceDir: string, staged: Record<string, string>) => {
  for (const [relative, content] of Object.entries(staged)) {
    write(stateDir, `.t3-import-ready/files/${relative}`, content);
  }
  write(
    stateDir,
    ".t3-import-ready/manifest.json",
    JSON.stringify({
      sourceDir,
      backupDir: "backups/t3-import-test",
      items: Object.keys(staged).map((path) => ({ path, kind: "file" })),
    }),
  );
};

const backups = (stateDir: string) => {
  const root = NodePath.join(stateDir, "backups");
  return NodeFS.existsSync(root)
    ? NodeFS.readdirSync(root).map((name) => NodePath.join(root, name))
    : [];
};

describe("T3 Code import", () => {
  it.effect("copies the import set, leaves the rest, and never changes the source", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir);
        const before = fingerprint(sourceDir);

        const result = yield* runImport({ sourceDir, stateDir });

        assert.deepEqual(fingerprint(sourceDir), before);
        assert.equal(readLabel(NodePath.join(stateDir, "statev2.sqlite")), "from T3 Code");
        for (const copied of [
          "settings.json",
          "keybindings.json",
          "keybindings-migrations",
          "client-settings.json",
          "themes/dusk.json",
          "attachments/a.png",
          "providers/antigravity/home/config.json",
          "browser-artifacts/shot.png",
          ...IMPORTED_SECRETS.map((name) => `secrets/${name}.bin`),
          "secrets/files/token",
        ]) {
          assert.isTrue(NodeFS.existsSync(NodePath.join(stateDir, copied)), copied);
        }
        for (const skipped of [
          ...SKIPPED_SECRETS.map((name) => `secrets/${name}.bin`),
          "environment-id",
          "anonymous-id",
          "server-runtime.json",
          "logs",
          "clerk",
          "relay-clients",
          "connection-catalog.json",
          "desktop-last-started-version",
        ]) {
          assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, skipped)), skipped);
        }
        assert.isUndefined(result.backupDir);
        assert.deepEqual(
          NodeFS.readdirSync(stateDir).filter((name) => name.startsWith(".t3-import")),
          [],
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("copies what a running T3 Code has committed only to its WAL", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir);
        const running = new NodeSqlite.DatabaseSync(NodePath.join(sourceDir, "statev2.sqlite"));
        yield* Effect.addFinalizer(() => Effect.sync(() => running.close()));
        running.exec("PRAGMA wal_autocheckpoint = 0");
        running.exec("UPDATE fixture SET label = 'committed to the WAL'");
        const before = fingerprint(sourceDir);

        yield* runImport({ sourceDir, stateDir });

        assert.deepEqual(fingerprint(sourceDir), before);
        assert.equal(readLabel(NodePath.join(stateDir, "statev2.sqlite")), "committed to the WAL");
      }),
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a database from a newer build and changes nothing", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir, BUILD_MIGRATION_HEAD + 1);
        makeDatabase(NodePath.join(stateDir, "statev2.sqlite"), { migration: 1, label: "mine" });

        const error = yield* Effect.flip(runImport({ sourceDir, stateDir }));

        assert.equal(error._tag, "T3ImportError");
        assert.include(error.message, `migration ${BUILD_MIGRATION_HEAD + 1}`);
        assert.equal(readLabel(NodePath.join(stateDir, "statev2.sqlite")), "mine");
        assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, "settings.json")));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "moves replaced state, WAL included, to a backup and keeps what it does not replace",
    () =>
      withDirectories(({ sourceDir, stateDir }) =>
        Effect.gen(function* () {
          makeSource(sourceDir);
          makeDatabase(NodePath.join(stateDir, "statev2.sqlite"), { migration: 1, label: "mine" });
          write(stateDir, "statev2.sqlite-wal", "my wal");
          write(stateDir, "settings.json", '{"source":"snw"}');
          write(stateDir, "secrets/server-signing-key.bin", "snw key");
          write(stateDir, "secrets/cloud-relay-url.bin", "snw cloud");
          write(stateDir, "environment-id", "snw-environment");

          const result = yield* runImport({ sourceDir, stateDir });

          const [backup] = backups(stateDir);
          assert.isDefined(backup);
          assert.equal(result.backupDir, NodePath.relative(stateDir, backup!));
          assert.equal(readLabel(NodePath.join(backup!, "statev2.sqlite")), "mine");
          assert.equal(
            NodeFS.readFileSync(NodePath.join(backup!, "statev2.sqlite-wal"), "utf8"),
            "my wal",
          );
          assert.equal(
            NodeFS.readFileSync(NodePath.join(backup!, "settings.json"), "utf8"),
            '{"source":"snw"}',
          );
          assert.equal(
            NodeFS.readFileSync(NodePath.join(backup!, "secrets/server-signing-key.bin"), "utf8"),
            "snw key",
          );
          assert.equal(readLabel(NodePath.join(stateDir, "statev2.sqlite")), "from T3 Code");
          assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, "statev2.sqlite-wal")));
          assert.equal(
            NodeFS.readFileSync(NodePath.join(stateDir, "secrets/cloud-relay-url.bin"), "utf8"),
            "snw cloud",
          );
          assert.equal(
            NodeFS.readFileSync(NodePath.join(stateDir, "environment-id"), "utf8"),
            "snw-environment",
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("applies a pending request once and records the result", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir);
        write(stateDir, T3_IMPORT_REQUEST_FILE, JSON.stringify({ sourceDir }));

        yield* applyPendingImport(stateDir);

        assert.equal(readLabel(NodePath.join(stateDir, "statev2.sqlite")), "from T3 Code");
        assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, T3_IMPORT_REQUEST_FILE)));
        const result = JSON.parse(
          NodeFS.readFileSync(NodePath.join(stateDir, "t3-import-result.json"), "utf8"),
        );
        assert.equal(result.sourceDir, sourceDir);
        assert.isUndefined(result.failure);

        // Without a request, a later start changes nothing.
        write(sourceDir, "settings.json", '{"source":"t3, later"}');
        yield* applyPendingImport(stateDir);
        assert.deepEqual(readJson(NodePath.join(stateDir, "settings.json")), {
          source: "t3",
          continueThreadsAfterServerUpdate: false,
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("pauses scheduled tasks and continuing threads in the copy, never in the source", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir);
        addScheduledTasks(NodePath.join(sourceDir, "statev2.sqlite"), {
          daily: true,
          hourly: true,
          paused: false,
        });
        write(
          sourceDir,
          "settings.json",
          JSON.stringify({
            source: "t3",
            continueThreadsAfterServerUpdate: true,
            projectSettingsOverrides: {
              on: { continueThreadsAfterServerUpdate: true, defaultAutoPull: true },
              off: { continueThreadsAfterServerUpdate: false },
            },
          }),
        );
        write(stateDir, T3_IMPORT_REQUEST_FILE, JSON.stringify({ sourceDir }));
        const before = fingerprint(sourceDir);

        yield* applyPendingImport(stateDir);

        assert.deepEqual(fingerprint(sourceDir), before);
        assert.deepEqual(readScheduledTasks(NodePath.join(stateDir, "statev2.sqlite")), [
          { id: "daily", enabled: 0, nextRunAt: null },
          { id: "hourly", enabled: 0, nextRunAt: null },
          { id: "paused", enabled: 0, nextRunAt: null },
        ]);
        assert.deepEqual(readJson(NodePath.join(stateDir, "settings.json")), {
          source: "t3",
          continueThreadsAfterServerUpdate: false,
          projectSettingsOverrides: {
            on: { defaultAutoPull: true },
            off: { continueThreadsAfterServerUpdate: false },
          },
        });
        assert.deepEqual(readResult(stateDir).paused, {
          scheduledTasks: 2,
          restartContinuation: true,
          threadWakes: 0,
          autoResumeOnLimit: false,
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("turns continuing threads off when T3 Code never saved settings", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir);
        NodeFS.rmSync(NodePath.join(sourceDir, "settings.json"));
        write(stateDir, "settings.json", '{"source":"snw"}');

        const result = yield* runAndRecordImport({ sourceDir, stateDir });

        // Continuing threads is on by default, so a missing setting is on.
        assert.deepEqual(readJson(NodePath.join(stateDir, "settings.json")), {
          source: "snw",
          continueThreadsAfterServerUpdate: false,
        });
        assert.equal(
          NodeFS.readFileSync(NodePath.join(stateDir, result.backupDir!, "settings.json"), "utf8"),
          '{"source":"snw"}',
        );
        assert.deepEqual(result.paused, {
          scheduledTasks: 0,
          restartContinuation: true,
          threadWakes: 0,
          autoResumeOnLimit: false,
        });
        assert.deepEqual(readResult(stateDir).paused, result.paused);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("turns resume after usage limits off in the copy, never in the source", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir);
        write(sourceDir, "settings.json", '{"source":"t3","autoResumeLimitedThreads":true}');
        const before = fingerprint(sourceDir);

        const result = yield* runAndRecordImport({ sourceDir, stateDir });

        assert.deepEqual(fingerprint(sourceDir), before);
        assert.deepEqual(readJson(NodePath.join(stateDir, "settings.json")), {
          source: "t3",
          autoResumeLimitedThreads: false,
          continueThreadsAfterServerUpdate: false,
        });
        assert.equal(result.paused?.autoResumeOnLimit, true);
        assert.deepEqual(readResult(stateDir).paused, result.paused);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  // T3Import.wakes.test.ts starts a server on an imported copy for the other wakes.
  it.effect("disarms usage-limit auto-resumes in the copy, never in the source", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir);
        addLimitRecoveries(NodePath.join(sourceDir, "statev2.sqlite"), {
          armed: true,
          manual: false,
        });
        const before = fingerprint(sourceDir);

        const result = yield* runImport({ sourceDir, stateDir });

        assert.deepEqual(fingerprint(sourceDir), before);
        assert.deepEqual(readLimitRecoveries(NodePath.join(stateDir, "statev2.sqlite")), {
          armed: false,
          manual: false,
        });
        assert.equal(result.paused?.threadWakes, 1);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("records a refused request and starts without it", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        write(stateDir, T3_IMPORT_REQUEST_FILE, JSON.stringify({ sourceDir }));

        yield* applyPendingImport(stateDir);

        assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, T3_IMPORT_REQUEST_FILE)));
        const result = JSON.parse(
          NodeFS.readFileSync(NodePath.join(stateDir, "t3-import-result.json"), "utf8"),
        );
        assert.include(result.failure, "No T3 Code database");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the previous state live after a crash and converges on rerun", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir);
        makeDatabase(NodePath.join(stateDir, "statev2.sqlite"), { migration: 1, label: "mine" });
        write(stateDir, "themes/mine.json", "{}");
        // A run killed while copying left a partial database behind.
        write(stateDir, ".t3-import-staging-2147483646-abc123/files/statev2.sqlite", "partial");

        // Publishing stops midway: macOS and Linux refuse to move a directory without write permission.
        NodeFS.chmodSync(NodePath.join(stateDir, "themes"), 0o500);
        const failure = yield* Effect.flip(runImport({ sourceDir, stateDir })).pipe(
          Effect.ensuring(
            Effect.sync(() => NodeFS.chmodSync(NodePath.join(stateDir, "themes"), 0o700)),
          ),
        );
        assert.equal(failure._tag, "T3ImportFileError");
        // Whatever was published is complete: the database is either the old one or the full copy.
        assert.include(
          ["mine", "from T3 Code"],
          readLabel(NodePath.join(stateDir, "statev2.sqlite")),
        );
        assert.isFalse(
          NodeFS.existsSync(NodePath.join(stateDir, ".t3-import-staging-2147483646-abc123")),
        );

        const before = fingerprint(sourceDir);
        yield* runImport({ sourceDir, stateDir });

        assert.deepEqual(fingerprint(sourceDir), before);
        assert.equal(readLabel(NodePath.join(stateDir, "statev2.sqlite")), "from T3 Code");
        assert.isTrue(NodeFS.existsSync(NodePath.join(stateDir, "themes/dusk.json")));
        assert.deepEqual(
          NodeFS.readdirSync(stateDir).filter((name) => name.startsWith(".t3-import")),
          [],
        );
        const kept = backups(stateDir).flatMap((backup) =>
          NodeFS.readdirSync(backup, { recursive: true }).map(String),
        );
        assert.include(kept, "themes/mine.json");
        assert.isTrue(
          backups(stateDir).some(
            (backup) =>
              NodeFS.existsSync(NodePath.join(backup, "statev2.sqlite")) &&
              readLabel(NodePath.join(backup, "statev2.sqlite")) === "mine",
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
  it.effect("refuses to start on a half-published database and finishes at the next start", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir);
        makeDatabase(NodePath.join(stateDir, "statev2.sqlite"), { migration: 1, label: "mine" });
        write(stateDir, T3_IMPORT_REQUEST_FILE, JSON.stringify({ sourceDir }));
        // The old database moves aside, then its stray journal cannot: a directory without write permission.
        const journal = NodePath.join(stateDir, "statev2.sqlite-journal");
        write(journal, "keep", "x");
        NodeFS.chmodSync(journal, 0o500);

        const failure = yield* Effect.flip(applyPendingImport(stateDir)).pipe(
          Effect.ensuring(Effect.sync(() => NodeFS.chmodSync(journal, 0o700))),
        );

        assert.equal(failure._tag, "T3ImportIncompleteError");
        assert.include(failure.message, NodePath.join(stateDir, ".t3-import-ready"));
        assert.include(failure.message, NodePath.join(stateDir, "backups"));
        assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, "statev2.sqlite")));

        yield* applyPendingImport(stateDir);

        assert.equal(readLabel(NodePath.join(stateDir, "statev2.sqlite")), "from T3 Code");
        const [backup, ...others] = backups(stateDir);
        assert.deepEqual(others, []);
        assert.isTrue(NodeFS.existsSync(NodePath.join(backup!, "statev2.sqlite-journal/keep")));
        // SQLite cannot open a database beside a directory named as its journal; read a copy.
        const copy = NodePath.join(stateDir, "backup-copy.sqlite");
        NodeFS.copyFileSync(NodePath.join(backup!, "statev2.sqlite"), copy);
        assert.equal(readLabel(copy), "mine");
        assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, T3_IMPORT_REQUEST_FILE)));
        assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, ".t3-import-ready")));
        assert.isUndefined(readResult(stateDir).failure);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("publishes a staged copy left by a crash without importing its request again", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir);
        write(stateDir, "settings.json", '{"source":"snw"}');
        writeReady(stateDir, sourceDir, { "settings.json": '{"source":"staged"}' });
        write(stateDir, T3_IMPORT_REQUEST_FILE, JSON.stringify({ sourceDir }));
        write(
          stateDir,
          "t3-import-result.json",
          JSON.stringify({ sourceDir, finishedAt: 1, failure: "an earlier failure" }),
        );

        yield* applyPendingImport(stateDir);

        assert.equal(
          NodeFS.readFileSync(NodePath.join(stateDir, "settings.json"), "utf8"),
          '{"source":"staged"}',
        );
        // The request already produced this copy: nothing else is copied and only one backup exists.
        assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, "statev2.sqlite")));
        assert.lengthOf(backups(stateDir), 1);
        assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, T3_IMPORT_REQUEST_FILE)));
        const result = readResult(stateDir);
        assert.equal(result.sourceDir, sourceDir);
        assert.isUndefined(result.failure);
        assert.equal(result.backupDir, "backups/t3-import-test");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("records a finished publish at startup even without a request", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        writeReady(stateDir, sourceDir, { "settings.json": '{"source":"staged"}' });
        write(
          stateDir,
          "t3-import-result.json",
          JSON.stringify({ sourceDir, finishedAt: 1, failure: "an earlier failure" }),
        );

        yield* applyPendingImport(stateDir);

        assert.isUndefined(readResult(stateDir).failure);
        assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, ".t3-import-ready")));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("discards a staged copy without a manifest and records the failure", () =>
    withDirectories(({ stateDir }) =>
      Effect.gen(function* () {
        write(stateDir, "settings.json", '{"source":"snw"}');
        write(stateDir, ".t3-import-ready/files/settings.json", '{"source":"staged"}');

        yield* applyPendingImport(stateDir);

        assert.deepEqual(
          NodeFS.readdirSync(stateDir).filter((name) => name.startsWith(".t3-import")),
          [],
        );
        assert.equal(
          NodeFS.readFileSync(NodePath.join(stateDir, "settings.json"), "utf8"),
          '{"source":"snw"}',
        );
        assert.include(readResult(stateDir).failure, "Nothing was replaced");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips links into T3 Code's directory and keeps links elsewhere", () =>
    withDirectories(({ sourceDir, stateDir }) =>
      Effect.gen(function* () {
        makeSource(sourceDir);
        const elsewhere = NodePath.join(sourceDir, "..", "..", "gemini");
        write(elsewhere, "settings.json", "{}");
        const home = NodePath.join(sourceDir, "providers", "antigravity", "home");
        NodeFS.symlinkSync(
          NodePath.join(sourceDir, "settings.json"),
          NodePath.join(home, "absolute"),
        );
        // Resolves into T3 Code's directory from Snow Code's at the same depth.
        NodeFS.symlinkSync("../../../../../t3/userdata/themes", NodePath.join(home, "relative"));
        NodeFS.symlinkSync(elsewhere, NodePath.join(home, "gemini"));
        NodeFS.symlinkSync(
          NodePath.join(sourceDir, "missing"),
          NodePath.join(sourceDir, "secrets", "dangling.bin"),
        );

        yield* runImport({ sourceDir, stateDir });

        const imported = NodePath.join(stateDir, "providers", "antigravity", "home");
        assert.isTrue(NodeFS.existsSync(NodePath.join(imported, "config.json")));
        assert.equal(NodeFS.readlinkSync(NodePath.join(imported, "gemini")), elsewhere);
        for (const skipped of ["absolute", "relative"]) {
          assert.throws(() => NodeFS.lstatSync(NodePath.join(imported, skipped)), /ENOENT/);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
