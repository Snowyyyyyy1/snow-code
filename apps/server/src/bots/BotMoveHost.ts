import {
  BotError,
  type BotId,
  botThreadTag,
  CommandId,
  isBotMoveId,
  isRuntimeModeAbove,
  type OrchestrationV2ThreadHandoff,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { movableConversation } from "../peer/handoff/movableConversation.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { BotMoveHost } from "./BotMove.ts";
import { BOT_MAIN_THREAD_RUNTIME_MODE } from "./BotService.ts";
import * as BotThreads from "./BotThreads.ts";

/** A bot's threads and tasks on this environment, as BotMove reads and changes them. */
export const layer = Layer.effect(
  BotMoveHost,
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    const imports = yield* ThreadImportService.ThreadImportService;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const botThreads = yield* BotThreads.BotThreads;

    const failed = (message: string) => (cause: unknown) => new BotError({ message, cause });
    const scratchProject = managedFolders.ensureScratchProject.pipe(
      Effect.map(({ projectId }) => projectId),
      Effect.mapError(failed("The bot's project could not be prepared here.")),
    );

    // Threads a bot opened are project threads: they run wherever the bot lives.
    const botShells = (botId: BotId) =>
      projections
        .getShellSnapshot()
        .pipe(
          Effect.map((snapshot) =>
            snapshot.threads.filter((shell) => (shell.tags ?? []).includes(botThreadTag(botId))),
          ),
        );

    const busyShells = (botId: BotId) =>
      botShells(botId).pipe(
        Effect.map((shells) => shells.filter((shell) => shell.activeRunId !== null)),
        // Waiting is a courtesy: once moving, the bot's data refuses writes whatever still runs.
        Effect.orElseSucceed((): ReadonlyArray<OrchestrationV2ThreadShell> => []),
      );

    const busyThreads: BotMoveHost["Service"]["busyThreads"] = (botId) =>
      busyShells(botId).pipe(Effect.map((shells) => shells.map((shell) => shell.id)));

    const stopTurns: BotMoveHost["Service"]["stopTurns"] = (botId) =>
      busyShells(botId).pipe(
        Effect.flatMap((shells) =>
          Effect.forEach(
            shells,
            (shell) =>
              threads
                .interruptThread({
                  projectId: shell.projectId,
                  commandId: CommandId.make(`bot-move-stop:${shell.id}:${shell.activeRunId}`),
                  threadId: shell.id,
                  ...(shell.activeRunId === null ? {} : { runId: shell.activeRunId }),
                  reason: "The bot is moving to another computer.",
                })
                .pipe(Effect.ignore),
            { discard: true },
          ),
        ),
      );

    const conversation: BotMoveHost["Service"]["conversation"] = (threadId) =>
      movableConversation(threads, threadId).pipe(
        Effect.mapError(failed("The bot's main conversation could not be read.")),
      );

    const setHandoff = (
      threadId: ThreadId,
      step: string,
      current: OrchestrationV2ThreadHandoff | undefined,
      wanted: OrchestrationV2ThreadHandoff | null,
    ) =>
      threads
        .dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make(`command:bot-move:${threadId}:${step}`),
          threadId,
          expected: current?.state ?? null,
          handoff: wanted,
        })
        .pipe(Effect.mapError(failed("The bot's threads could not be marked.")));

    const readBotShells = (botId: BotId) =>
      botShells(botId).pipe(Effect.mapError(failed("The bot's threads could not be read.")));

    const markThreads: BotMoveHost["Service"]["markThreads"] = Effect.fn("BotMoveHost.markThreads")(
      function* (input) {
        const { home, mainThreadId } = input;
        const holding: OrchestrationV2ThreadHandoff = {
          state: "departing",
          handoffId: home.moveId,
          environmentId: home.environmentId,
          label: home.label,
        };
        const wantedFor = (threadId: ThreadId): OrchestrationV2ThreadHandoff =>
          input.state === "moved" && threadId === mainThreadId
            ? {
                state: "departed",
                handoffId: home.moveId,
                environmentId: home.environmentId,
                label: home.label,
                threadId: input.destinationThreadId,
              }
            : holding;
        const shells = yield* readBotShells(input.botId);
        const ids = [
          mainThreadId,
          ...shells.map((shell) => shell.id).filter((id) => id !== mainThreadId),
        ];
        yield* Effect.forEach(
          ids,
          Effect.fnUntraced(function* (threadId) {
            const shell = yield* threads
              .getThreadShell(threadId)
              .pipe(Effect.mapError(failed("The bot's threads could not be read.")));
            const current = shell?.handoff;
            const wanted = wantedFor(threadId);
            // Retries find the step done; a copy an earlier move left behind stays as it is.
            if (
              shell === null ||
              current?.state === wanted.state ||
              current?.state === "departed"
            ) {
              return;
            }
            yield* setHandoff(threadId, `${home.moveId}:${wanted.state}`, current, wanted);
          }),
          { discard: true },
        );
      },
    );

    const releaseThreads: BotMoveHost["Service"]["releaseThreads"] = Effect.fn(
      "BotMoveHost.releaseThreads",
    )(function* (botId) {
      const held = (yield* readBotShells(botId)).filter(
        (shell) => shell.handoff?.state === "departing" && isBotMoveId(shell.handoff.handoffId),
      );
      yield* Effect.forEach(
        held,
        (shell) => setHandoff(shell.id, `${shell.handoff?.handoffId}:clear`, shell.handoff, null),
        { discard: true },
      );
    });

    const tasks: BotMoveHost["Service"]["tasks"] = (botId) =>
      scheduledTasks.list().pipe(
        Effect.map(({ tasks: all }) => all.filter((task) => task.botId === botId)),
        Effect.orElseSucceed(() => []),
      );

    const pauseTasks: BotMoveHost["Service"]["pauseTasks"] = (paused) =>
      Effect.forEach(
        paused.filter((task) => task.enabled),
        (task) =>
          scheduledTasks.setEnabled({ id: task.id, enabled: false }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("could not pause a moved bot's task", {
                taskId: task.id,
                reason: error.message,
              }),
            ),
          ),
        { discard: true },
      );

    /** The bot's main-thread mode, lowered to what the link that moved it allows. */
    const mainThreadMode = (linkMode: Parameters<typeof isRuntimeModeAbove>[0]) =>
      isRuntimeModeAbove(BOT_MAIN_THREAD_RUNTIME_MODE, linkMode)
        ? linkMode
        : BOT_MAIN_THREAD_RUNTIME_MODE;

    const importMainThread: BotMoveHost["Service"]["importMainThread"] = Effect.fn(
      "BotMoveHost.importMainThread",
    )(function* (input) {
      const projectId = yield* scratchProject;
      const pick = yield* botThreads.pickModel({ chain: input.bot.modelChain, projectId });
      const imported = yield* imports
        .importThread({
          source: { ...input.source, handoffId: input.moveId },
          projectId,
          title: input.bot.displayName,
          modelSelection: pick.selection,
          worktreePath: input.workspacePath,
          messages: input.messages,
          runtimeMode: mainThreadMode(input.runtimeMode),
          interactionMode: input.interactionMode,
          linkOrigin: input.linkOrigin,
        })
        .pipe(Effect.mapError(failed("The bot's main thread could not be created here.")));
      yield* threads
        .dispatch({
          type: "thread.bot.set",
          commandId: CommandId.make(`bot-move-main:${input.moveId}`),
          threadId: imported.threadId,
          botId: input.bot.id,
        })
        .pipe(Effect.mapError(failed("The bot's main thread could not be tagged.")));
      return imported.threadId;
    });

    const dropThread: BotMoveHost["Service"]["dropThread"] = (threadId) =>
      threads
        .dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`bot-move-drop:${threadId}`),
          threadId,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("could not delete a bot move's unfinished thread", {
              threadId,
              reason: error.message,
            }),
          ),
        );

    const createTasks: BotMoveHost["Service"]["createTasks"] = Effect.fn("BotMoveHost.createTasks")(
      function* (input) {
        const projectId = yield* scratchProject.pipe(Effect.option);
        if (projectId._tag === "None") {
          return input.tasks.map((task) => `“${task.title}” could not be scheduled here.`);
        }
        const notices: Array<string> = [];
        const known = new Set(
          yield* scheduledTasks.list().pipe(
            Effect.map(({ tasks: all }) => all.map((task) => task.id)),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          ),
        );
        for (const task of input.tasks) {
          // The task's own model when this environment has it, else the bot's.
          const pick = yield* botThreads.pickModel({
            chain: [task.modelSelection, ...input.bot.modelChain],
            projectId: projectId.value,
          });
          yield* scheduledTasks
            .upsert({
              id: task.id,
              title: task.title,
              prompt: task.prompt,
              enabled: task.enabled,
              schedule: task.schedule,
              projectId: projectId.value,
              // With no thread of its own, a bot's continue task runs in the bot's main thread.
              unbindThread: true,
              ...(task.threadMode === undefined ? {} : { threadMode: task.threadMode }),
              workspaceStrategy: { type: "existing_worktree", worktreePath: input.workspacePath },
              modelSelection: pick.selection,
              runtimeMode: mainThreadMode(input.runtimeMode),
              interactionMode: task.interactionMode,
              createdBy: "user",
              creationSource: "server",
              botId: input.bot.id,
            })
            .pipe(
              // A webhook answers at this computer's address. One that was here before keeps
              // the address it had; a new one needs its sender pointed here.
              Effect.tap(({ task: saved }) =>
                task.schedule.type !== "webhook" || known.has(task.id)
                  ? Effect.void
                  : Effect.sync(() =>
                      notices.push(
                        saved.webhook?.url == null
                          ? `“${task.title}” has a new webhook address on this computer. Point its sender there.`
                          : `“${task.title}” now listens at ${saved.webhook.url}. Point its sender there.`,
                      ),
                    ),
              ),
              Effect.catch((error) =>
                Effect.sync(() =>
                  notices.push(`“${task.title}” could not be scheduled here: ${error.message}`),
                ),
              ),
            );
        }
        return notices;
      },
    );

    return BotMoveHost.of({
      busyThreads,
      stopTurns,
      conversation,
      markThreads,
      releaseThreads,
      tasks,
      pauseTasks,
      importMainThread,
      dropThread,
      createTasks,
    });
  }),
);
