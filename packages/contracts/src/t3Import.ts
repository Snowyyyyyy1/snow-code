import * as Schema from "effect/Schema";

/** Upstream T3 Code's name, passed to copy as a value so product-name substitution leaves it alone. */
export const T3_IMPORT_SOURCE_APP_NAME = "T3 Code";

/** Upstream T3 Code's state directory, relative to the home directory. */
export const T3_IMPORT_DEFAULT_SOURCE_SEGMENTS = [".t3", "userdata"] as const;

/** In the state directory: the server imports from this source at its next start. */
export const T3_IMPORT_REQUEST_FILE = "t3-import-requested.json";

/** In the state directory: a staged import the server publishes at its next start. */
export const T3_IMPORT_READY_DIR = ".t3-import-ready";

/** In the state directory: how the last import ended. */
export const T3_IMPORT_RESULT_FILE = "t3-import-result.json";

export const T3ImportRequest = Schema.Struct({ sourceDir: Schema.String });
export type T3ImportRequest = typeof T3ImportRequest.Type;

/** What an import turned off so nothing from T3 Code runs on its own; Settings turns each back on. */
export const T3ImportPaused = Schema.Struct({
  /** Scheduled tasks paused, as pausing one in Settings does. */
  scheduledTasks: Schema.Number,
  /** Whether Continue threads after restarts was on, globally or for a project, and is now off. */
  restartContinuation: Schema.Boolean,
  /**
   * Delegated task results, pending completion wakes, unread steers and usage-limit auto-resumes
   * that no longer start a turn. Their threads stay as they were; the user continues them.
   */
  threadWakes: Schema.optionalKey(Schema.Number),
  /** Whether Resume after usage limits was on and is now off. */
  autoResumeOnLimit: Schema.optionalKey(Schema.Boolean),
});
export type T3ImportPaused = typeof T3ImportPaused.Type;

export const T3ImportResult = Schema.Struct({
  sourceDir: Schema.String,
  finishedAt: Schema.Number,
  /** Where this machine's replaced data went, relative to its state directory. */
  backupDir: Schema.optionalKey(Schema.String),
  failure: Schema.optionalKey(Schema.String),
  paused: Schema.optionalKey(T3ImportPaused),
});
export type T3ImportResult = typeof T3ImportResult.Type;

export const T3ImportStatus = Schema.Struct({
  sourceDir: Schema.String,
  /** False when the source has no T3 Code database; there is nothing to offer. */
  sourceFound: Schema.Boolean,
  /** Why the found source cannot be imported by this build. */
  blockedReason: Schema.optionalKey(Schema.String),
  pending: Schema.Boolean,
  /** Whether requesting restarts the server; otherwise the user restarts it. */
  canRestart: Schema.Boolean,
  lastResult: Schema.optionalKey(T3ImportResult),
});
export type T3ImportStatus = typeof T3ImportStatus.Type;

export const T3ImportRequestOutcome = Schema.Struct({ restarting: Schema.Boolean });
export type T3ImportRequestOutcome = typeof T3ImportRequestOutcome.Type;

export class T3ImportError extends Schema.TaggedError<T3ImportError>()("T3ImportError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}
