import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";

import { formatBytes } from "./doctor.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import * as T3Import from "../t3Import/T3Import.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

export class CliImportError extends Schema.TaggedError<CliImportError>()("CliImportError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const printRefusal = (error: { readonly message: string }) =>
  Console.error(error.message).pipe(
    Effect.andThen(
      Effect.sync(() => {
        process.exitCode = 1;
      }),
    ),
  );

const runImportT3 = Effect.fn("cli.import.t3")(function* (input: {
  readonly sourceDir: string;
  readonly stateDir: string;
  readonly serverRuntimeStatePath: string;
  readonly assumeYes: boolean;
}) {
  const path = yield* Path.Path;
  const plan = yield* T3Import.planImport(input);
  yield* Console.log(`Import from T3 Code at ${plan.sourceDir} into ${plan.stateDir}:`);
  for (const item of plan.items) yield* Console.log(`  ${item.path} (${formatBytes(item.bytes)})`);
  yield* Console.log("Not imported:");
  for (const skipped of T3Import.NOT_IMPORTED) yield* Console.log(`  ${skipped}`);
  yield* Console.log(
    plan.replacesDatabase
      ? `Snow Code's current data that the import replaces is moved to ${path.join(plan.stateDir, "backups")} first. T3 Code's data is not changed.`
      : "T3 Code's data is not changed.",
  );
  yield* Console.log(
    "Quit T3 Code before importing. A thread you continue in Snow Code continues the same Claude or Codex session it used in T3 Code, so don't continue the same thread in both apps at the same time.",
  );

  if (!input.assumeYes) {
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      return yield* new CliImportError({
        reason:
          "Not a terminal, so nothing was imported. Rerun with --yes to confirm from a script.",
      });
    }
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({ message: "Import this data into Snow Code?", initial: false }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) {
      yield* Console.log("Nothing was imported.");
      return;
    }
  }

  // The lock keeps a server from opening the database while the import replaces it.
  const result = yield* ServerOwnership.holdServerOwnershipLock(input.serverRuntimeStatePath).pipe(
    Effect.catchTags({
      ServerAlreadyRunningError: () =>
        Effect.fail(
          new CliImportError({
            reason:
              "Snow Code is running on this data directory. Quit the Snow Code app and stop `snw serve` or the background service, then run this again.",
          }),
        ),
    }),
    Effect.andThen(T3Import.runAndRecordImport(input)),
    Effect.scoped,
  );
  yield* Console.log(
    "Imported T3 Code's data. Paired devices and linked machines need to pair again.",
  );
  if (result.backupDir !== undefined) {
    yield* Console.log(
      `Snow Code's previous data is in ${path.join(input.stateDir, result.backupDir)}.`,
    );
  }
  const scheduledTasks = result.paused?.scheduledTasks ?? 0;
  if (scheduledTasks > 0) {
    yield* Console.log(
      `Paused ${scheduledTasks} scheduled ${scheduledTasks === 1 ? "task" : "tasks"} from T3 Code so nothing runs on its own. Resume them in Settings → Scheduled tasks.`,
    );
  }
  if (result.paused?.restartContinuation === true) {
    yield* Console.log(
      "Turned off Continue threads after restarts so interrupted threads do not resume on their own. Turn it back on in Settings → Maintenance.",
    );
  }
  if (result.paused?.autoResumeOnLimit === true) {
    yield* Console.log(
      "Turned off Resume after usage limits so threads do not resume on their own when a limit resets. Turn it back on in Settings → Usage limits.",
    );
  }
});

const importT3Command = Command.make("t3", {
  ...projectLocationFlags,
  from: Flag.String("from").pipe(
    Flag.withDescription("T3 Code's data directory. Defaults to ~/.t3/userdata."),
    Flag.optional,
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Import without asking. Required from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Copy threads, projects, settings, and attachments from T3 Code into Snow Code. T3 Code's data is not changed.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      // Nothing is written to the state directory before the user confirms.
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        quietLogs: true,
        prepareDirectories: false,
      });
      const path = yield* Path.Path;
      const sourceDir = Option.isSome(flags.from)
        ? path.resolve(yield* expandHomePath(flags.from.value))
        : yield* T3Import.defaultSourceDir;
      return yield* runImportT3({
        sourceDir,
        stateDir: config.stateDir,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
        assumeYes: flags.yes,
      });
    }).pipe(
      Effect.catchTags({
        CliImportError: printRefusal,
        T3ImportError: printRefusal,
        T3ImportFileError: printRefusal,
        T3ImportIncompleteError: printRefusal,
        DiskSpaceCheckError: printRefusal,
        ServerOwnershipError: printRefusal,
        PlatformError: printRefusal,
      }),
    ),
  ),
);

export const importCommand = Command.make("import").pipe(
  Command.withDescription("Bring data from another app into Snow Code."),
  Command.withSubcommands([importT3Command]),
);
