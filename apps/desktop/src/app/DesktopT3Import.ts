import {
  T3_IMPORT_DEFAULT_SOURCE_SEGMENTS,
  T3_IMPORT_READY_DIR,
  T3_IMPORT_REQUEST_FILE,
  T3_IMPORT_RESULT_FILE,
  T3_IMPORT_SOURCE_APP_NAME,
  type T3ImportPaused,
  T3ImportRequest,
  T3ImportResult,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { otherAppName } from "@t3tools/shared/productNameSubstitution";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(T3ImportRequest));
const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(T3ImportResult));
// Names the other app, so the product-name substitution keeps "T3 Code" here.
const app = otherAppName(T3_IMPORT_SOURCE_APP_NAME);

/**
 * On the first launch, before the backend starts, offers to import T3 Code's data. A yes leaves a
 * request the backend applies as it starts. Snow Code's own database, a pending request, or a staged
 * import mean the offer is settled; Settings offers the import from then on. Returns when it
 * recorded the request, if it did.
 */
export const offerOnFirstLaunch = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const path = environment.path;
  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  const settled = Effect.forEach(
    ["statev2.sqlite", T3_IMPORT_REQUEST_FILE, T3_IMPORT_READY_DIR],
    (name) => exists(path.join(environment.stateDir, name)),
  ).pipe(Effect.map((found) => found.includes(true)));
  if (environment.isDevelopment || (yield* settled)) return Option.none<number>();
  const sourceDir = path.join(
    yield* HostProcess.HomeDirectory,
    ...T3_IMPORT_DEFAULT_SOURCE_SEGMENTS,
  );
  if (!(yield* exists(path.join(sourceDir, "statev2.sqlite")))) return Option.none<number>();

  const { response } = yield* dialog.showMessageBox({
    type: "question",
    buttons: [m(msg("Import")), m(msg("Not now"))],
    defaultId: 0,
    cancelId: 1,
    message: m(msg`Import your data from ${{ app }}?`),
    detail: [
      m(
        msg`Snow Code can copy your threads, projects, settings, and attachments from ${{ app }}. ${{ app }} and its data are not changed. Devices paired with ${{ app }} need to pair again. You can also import later from Settings.`,
      ),
      m(
        msg`Quit ${{ app }} before importing. A thread you continue in Snow Code continues the same Claude or Codex session it used in ${{ app }}, so don't continue the same thread in both apps at the same time.`,
      ),
    ].join("\n\n"),
  });
  // The dialog can stay open while a server started another way creates data or a request.
  if (response !== 0 || (yield* settled)) return Option.none<number>();
  const requestedAt = yield* Clock.currentTimeMillis;
  yield* writeFileStringAtomically({
    filePath: path.join(environment.stateDir, T3_IMPORT_REQUEST_FILE),
    contents: yield* encodeRequest({ sourceDir }),
  });
  return Option.some(requestedAt);
}).pipe(
  // The offer must never keep the app from starting.
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not offer the T3 Code import", { cause }).pipe(
      Effect.as(Option.none<number>()),
    ),
  ),
  Effect.withSpan("desktop.t3Import.offerOnFirstLaunch"),
);

const settingsNotice = (paused: T3ImportPaused | undefined) => {
  const tasks = (paused?.scheduledTasks ?? 0) > 0;
  if (tasks && paused?.restartContinuation === true) {
    return m(
      msg`Scheduled tasks from ${{ app }} are paused and Continue threads after restarts is off, so nothing runs on its own. You can turn them back on in Settings.`,
    );
  }
  if (tasks) {
    return m(
      msg`Scheduled tasks from ${{ app }} are paused, so they don't run on their own. You can resume them in Settings.`,
    );
  }
  if (paused?.restartContinuation === true) {
    return m(
      msg`Continue threads after restarts is off, so threads from ${{ app }} don't resume on their own. You can turn it back on in Settings.`,
    );
  }
  return undefined;
};

const pausedNotice = (paused: T3ImportPaused | undefined) => {
  const notes = [
    settingsNotice(paused),
    paused?.autoResumeOnLimit === true
      ? m(
          msg`Resume after usage limits is off, so threads from ${{ app }} don't resume on their own when a limit resets. You can turn it back on in Settings.`,
        )
      : undefined,
  ].filter((note) => note !== undefined);
  return notes.length === 0 ? undefined : notes.join(" ");
};

/** Once the backend that applied the requested import is ready, says what the import paused. */
export const reportPausedAfterImport = Effect.fn("desktop.t3Import.reportPausedAfterImport")(
  function* (requestedAt: number, backendReady: Effect.Effect<boolean>) {
    if (!(yield* backendReady)) return;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fs = yield* FileSystem.FileSystem;
    const result = yield* fs
      .readFileString(environment.path.join(environment.stateDir, T3_IMPORT_RESULT_FILE))
      .pipe(Effect.flatMap(decodeResult), Effect.option);
    // A result older than the request is from an earlier attempt.
    if (Option.isNone(result) || result.value.finishedAt < requestedAt) return;
    if (result.value.failure !== undefined) return;
    const detail = pausedNotice(result.value.paused);
    if (detail === undefined) return;
    yield* (yield* ElectronDialog.ElectronDialog).showMessageBox({
      type: "info",
      buttons: [m(msg("OK"))],
      message: m(msg`Imported your data from ${{ app }}`),
      detail,
    });
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not report what the T3 Code import paused", { cause }),
  ),
);
