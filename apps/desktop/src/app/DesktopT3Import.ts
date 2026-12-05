import {
  T3_IMPORT_DEFAULT_SOURCE_SEGMENTS,
  T3_IMPORT_READY_DIR,
  T3_IMPORT_REQUEST_FILE,
  T3_IMPORT_SOURCE_APP_NAME,
  T3ImportRequest,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(T3ImportRequest));

/**
 * On the first launch, before the backend starts, offers to import T3 Code's data. A yes leaves a
 * request the backend applies as it starts. Snow Code's own database, a pending request, or a staged
 * import mean the offer is settled; Settings offers the import from then on.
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
  if (environment.isDevelopment || (yield* settled)) return;
  const sourceDir = path.join(
    yield* HostProcess.HomeDirectory,
    ...T3_IMPORT_DEFAULT_SOURCE_SEGMENTS,
  );
  if (!(yield* exists(path.join(sourceDir, "statev2.sqlite")))) return;

  const app = T3_IMPORT_SOURCE_APP_NAME;
  const { response } = yield* dialog.showMessageBox({
    type: "question",
    buttons: [m(msg("Import")), m(msg("Not now"))],
    defaultId: 0,
    cancelId: 1,
    message: m(msg`Import your data from ${{ app }}?`),
    detail: m(
      msg`Snow Code can copy your threads, projects, settings, and attachments from ${{ app }}. ${{ app }} and its data are not changed. Devices paired with ${{ app }} need to pair again. You can also import later from Settings.`,
    ),
  });
  // The dialog can stay open while a server started another way creates data or a request.
  if (response !== 0 || (yield* settled)) return;
  yield* writeFileStringAtomically({
    filePath: path.join(environment.stateDir, T3_IMPORT_REQUEST_FILE),
    contents: yield* encodeRequest({ sourceDir }),
  });
}).pipe(
  // The offer must never keep the app from starting.
  Effect.catchCause((cause) => Effect.logWarning("Could not offer the T3 Code import", { cause })),
  Effect.withSpan("desktop.t3Import.offerOnFirstLaunch"),
);
