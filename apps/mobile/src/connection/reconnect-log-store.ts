// This device's reconnect records: the newest 200, kept in the app's documents as
// reconnect-log.json. Nothing uploads them; Settings → Diagnostics copies them as text.
import { ReconnectLog } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { Platform } from "react-native";

import { writeFileAtomically } from "../lib/atomic-file";

const RECONNECT_LOG_FILE_NAME = "reconnect-log.json";
const MAX_RECORDS = 200;

const ReconnectRecordSchema = Schema.Struct({
  environmentId: Schema.String,
  platform: Schema.Literals(["desktop", "web", "ios", "android", "unknown"]),
  cause: Schema.Literals([
    "sleep",
    "network-change",
    "app-resume",
    "user-retry",
    "unanswered-request",
    "timeout",
    "server-closed",
    "socket-closed",
  ]),
  lastFailure: Schema.NullOr(Schema.String),
  disconnectedAt: Schema.Number,
  recoveredAt: Schema.Number,
  durationMs: Schema.Number,
  attempts: Schema.Number,
  route: Schema.Literals([
    "relay",
    "loopback",
    "lan",
    "tailnet",
    "vpn",
    "p2p",
    "public",
    "ssh",
    "unknown",
  ]),
});

const ReconnectRecordsJson = Schema.fromJsonString(Schema.Array(ReconnectRecordSchema));
const decodeReconnectRecords = Schema.decodeEffect(ReconnectRecordsJson);
const encodeReconnectRecords = Schema.encodeEffect(ReconnectRecordsJson);

class ReconnectLogStorageError extends Schema.TaggedError<ReconnectLogStorageError>()(
  "ReconnectLogStorageError",
  {
    operation: Schema.Literals(["read", "write"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Reconnect log ${this.operation} failed.`;
  }
}

// One lock per process keeps two quick appends from reading the same file state.
const appendLock = Semaphore.makeUnsafe(1);

async function getReconnectLogFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, RECONNECT_LOG_FILE_NAME);
}

const loadReconnectRecords = Effect.fn("mobile.reconnectLog.load")(function* () {
  const raw = yield* Effect.tryPromise({
    try: async () => {
      const file = await getReconnectLogFile();
      return file.exists ? await file.text() : null;
    },
    catch: (cause) => new ReconnectLogStorageError({ operation: "read", cause }),
  });
  if (raw === null) {
    return [] as ReadonlyArray<ReconnectLog.ReconnectRecord>;
  }
  return yield* decodeReconnectRecords(raw).pipe(
    Effect.catch((error) =>
      Effect.logWarning("[reconnect-log] discarding corrupt reconnect log", error).pipe(
        Effect.as([] as ReadonlyArray<ReconnectLog.ReconnectRecord>),
      ),
    ),
  );
});

/** Appends one record and keeps the newest 200. A failed write logs a warning and drops the record. */
export const appendReconnectRecord = (record: ReconnectLog.ReconnectRecord): Effect.Effect<void> =>
  appendLock
    .withPermits(1)(
      Effect.gen(function* () {
        // A failed read skips the append. Writing over an unread file would erase the history.
        const records = yield* loadReconnectRecords();
        const next = [...records, record].slice(-MAX_RECORDS);
        const encoded = yield* encodeReconnectRecords(next).pipe(
          Effect.mapError((cause) => new ReconnectLogStorageError({ operation: "write", cause })),
        );
        yield* Effect.tryPromise({
          try: async () => {
            const file = await getReconnectLogFile();
            await writeFileAtomically(file, encoded);
          },
          catch: (cause) => new ReconnectLogStorageError({ operation: "write", cause }),
        });
      }),
    )
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("[reconnect-log] could not append a reconnect record", error),
      ),
    );

/** Reads the stored records, oldest first. A missing or unreadable file reads as no records. */
export const readReconnectRecords: Effect.Effect<ReadonlyArray<ReconnectLog.ReconnectRecord>> =
  loadReconnectRecords().pipe(
    Effect.catch((error) =>
      Effect.logWarning("[reconnect-log] could not read the reconnect log", error).pipe(
        Effect.as([] as ReadonlyArray<ReconnectLog.ReconnectRecord>),
      ),
    ),
  );

/** One JSON object per line, newest record last. */
export function formatReconnectRecords(
  records: ReadonlyArray<ReconnectLog.ReconnectRecord>,
): string {
  return records.map((record) => JSON.stringify(record)).join("\n");
}

export const layerReconnectLog = Layer.succeed(
  ReconnectLog.ReconnectLog,
  ReconnectLog.ReconnectLog.of({
    platform: Platform.OS === "android" ? "android" : "ios",
    record: appendReconnectRecord,
  }),
);
