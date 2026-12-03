import {
  type Bot,
  type BotCreateInput,
  BotError,
  type BotId,
  botThreadTag,
  type BotUpdateInput,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  isRuntimeModeAbove,
  type ProjectId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotStore from "./BotStore.ts";
import * as BotThreads from "./BotThreads.ts";
import { PRIVATE_BOT_MAX_RUNTIME_MODE } from "./privateBots.ts";

export const BOT_MAIN_THREAD_RUNTIME_MODE: RuntimeMode = "auto";

export class BotService extends Context.Service<
  BotService,
  {
    /** Creates the bot and its main thread in its workspace; a bot whose thread fails is removed. */
    readonly create: (input: BotCreateInput) => Effect.Effect<Bot, BotError>;
    /**
     * A bot that becomes primary gets its daily proposal task first, so a failed one saves nothing.
     * A bot that becomes private moves its threads above auto down to auto. A thread that refuses,
     * because it is running work, stays as it is and is named in a notice in the bot's main thread.
     */
    readonly update: (input: BotUpdateInput) => Effect.Effect<Bot, BotError>;
    /** Deletes the bot's tasks and files and untags its threads, archived ones too; threads stay. */
    readonly delete: (id: BotId) => Effect.Effect<void, BotError>;
  }
>()("t3/bots/BotService") {}

export const PROPOSAL_TASK_PROMPT = [
  "Daily check-in. Review recent work: your own recent threads (recall with no query), and the user's open threads and pull requests if your tools can see them.",
  "Then propose up to three next steps you could take, one line each with the reason.",
  "Do not start any of them. Wait for the user to pick one. If nothing is worth proposing, say so in one line.",
].join("\n");

/** The id the primary bot's proposal task is saved under, so it is created at most once per bot. */
export const proposalTaskCommandId = (botId: BotId) => CommandId.make(`bot-proposals:${botId}`);

export const layer = Layer.effect(
  BotService,
  Effect.gen(function* () {
    const { botsDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    const botStore = yield* BotStore.BotStore;
    const botThreads = yield* BotThreads.BotThreads;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

    // The main thread works in the bot's own folder, which only a No project thread can hold.
    const scratchProject = managedFolders.ensureScratchProject.pipe(
      Effect.map(({ projectId }) => projectId),
      Effect.mapError(
        (cause) =>
          new BotError({
            message: `A bot's main thread is a thread without a project. ${cause.message}`,
            cause,
          }),
      ),
    );
    const workspaceStrategy = (botId: BotId) =>
      ({
        type: "existing_worktree",
        worktreePath: path.join(botsDir, botId, "workspace"),
      }) as const;

    // Removing primary keeps the task, and a task the user deleted stays deleted until the bot
    // becomes primary again.
    const ensureProposalTask = Effect.fn("BotService.ensureProposalTask")(
      function* (bot: Bot, projectId: ProjectId) {
        const commandId = proposalTaskCommandId(bot.id);
        const { tasks } = yield* scheduledTasks.list();
        const id = ScheduledTaskService.scheduledTaskIdForCommand(commandId);
        if (tasks.some((task) => task.id === id)) return;
        const pick = yield* botThreads.pickModel({ chain: bot.modelChain, projectId });
        yield* scheduledTasks.upsert({
          commandId,
          title: "Daily proposals",
          prompt: PROPOSAL_TASK_PROMPT,
          enabled: true,
          // No time zone: the server's.
          schedule: { type: "cron", expression: "0 9 * * *" },
          projectId,
          // With no thread of its own, a bot's continue task runs in the bot's main thread.
          threadMode: "continue",
          workspaceStrategy: workspaceStrategy(bot.id),
          modelSelection: pick.selection,
          runtimeMode: "auto",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdBy: "user",
          creationSource: "server",
          botId: bot.id,
        });
      },
      Effect.mapError(
        (cause) =>
          new BotError({
            message: "The primary bot's daily proposal task could not be created.",
            cause,
          }),
      ),
    );

    const create: BotService["Service"]["create"] = Effect.fn("BotService.create")(
      function* (input) {
        const projectId = yield* scratchProject;
        const bot = yield* botStore.create(input);
        return yield* Effect.gen(function* () {
          const pick = yield* botThreads.pickModel({ chain: bot.modelChain, projectId });
          const { threadId } = yield* threadLaunch
            .launch({
              commandId: CommandId.make(`bot-main-thread:${bot.id}`),
              projectId,
              title: bot.displayName,
              titleRenamed: true,
              modelSelection: pick.selection,
              runtimeMode: BOT_MAIN_THREAD_RUNTIME_MODE,
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              workspaceStrategy: workspaceStrategy(bot.id),
              tags: [botThreadTag(bot.id)],
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new BotError({
                    message: "The bot's main thread could not be created.",
                    botId: bot.id,
                    cause,
                  }),
              ),
            );
          const notice = BotThreads.modelFallbackNotice(pick);
          if (notice !== null) {
            yield* botThreads.postNotice({
              threadId,
              key: "model-fallback",
              title: "Model fallback",
              message: notice,
            });
          }
          const saved = yield* botStore.update({ id: bot.id, mainThreadId: threadId });
          if (saved.primary) yield* ensureProposalTask(saved, projectId);
          return saved;
        }).pipe(Effect.tapError(() => botStore.delete(bot.id).pipe(Effect.ignore)));
      },
    );

    const failed = (message: string, botId: BotId) => (cause: unknown) =>
      new BotError({ message, botId, cause });

    const taggedThreads = (id: BotId) =>
      sql<{
        readonly threadId: string;
        readonly title: string;
        readonly runtimeMode: RuntimeMode;
      }>`
        SELECT DISTINCT t.thread_id AS "threadId", t.title, t.runtime_mode AS "runtimeMode"
        FROM orchestration_v2_projection_threads AS t
        JOIN json_each(t.payload_json, '$.tags') AS tag
        WHERE t.deleted_at IS NULL AND tag.value = ${botThreadTag(id)}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(failed("The bot's threads could not be read.", id)),
      );

    const leaveFullAccess = Effect.fn("BotService.leaveFullAccess")(function* (bot: Bot) {
      const above = (yield* taggedThreads(bot.id)).filter((thread) =>
        isRuntimeModeAbove(thread.runtimeMode, PRIVATE_BOT_MAX_RUNTIME_MODE),
      );
      const stuck = (yield* Effect.forEach(above, (thread) =>
        threads
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`bot-private:${bot.id}:${thread.threadId}:${bot.updatedAt}`),
            threadId: ThreadId.make(thread.threadId),
            runtimeMode: PRIVATE_BOT_MAX_RUNTIME_MODE,
          })
          .pipe(
            Effect.as([]),
            Effect.catch((cause) =>
              Effect.logWarning("A private bot's thread stayed in full access", {
                botId: bot.id,
                threadId: thread.threadId,
                cause,
              }).pipe(Effect.as([thread])),
            ),
          ),
      )).flat();
      if (stuck.length === 0 || bot.mainThreadId === null) return;
      yield* botThreads.postNotice({
        threadId: bot.mainThreadId,
        key: `private-full-access:${bot.updatedAt}`,
        title: "Threads still in full access",
        message: [
          `${bot.displayName} is private now, but these threads were running work and stayed in full access:`,
          ...stuck.map((thread) => `- ${thread.title}`),
          "Switch each one to Auto or lower when it finishes.",
        ].join("\n"),
      });
    });

    const update: BotService["Service"]["update"] = Effect.fn("BotService.update")(
      function* (input) {
        const before =
          input.primary === true || input.private === true ? yield* botStore.get(input.id) : null;
        if (input.primary === true && before?.primary === false) {
          yield* ensureProposalTask(
            { ...before, modelChain: input.modelChain ?? before.modelChain },
            yield* scratchProject,
          );
        }
        const saved = yield* botStore.update(input);
        // Saved first, so no user command can put a thread back in full access while this runs.
        if (input.private === true && before?.private === false) yield* leaveFullAccess(saved);
        return saved;
      },
    );

    const deleteBot: BotService["Service"]["delete"] = Effect.fn("BotService.delete")(
      function* (id) {
        yield* botStore.get(id);
        // Tasks first, so none starts another tagged thread while the tags come off.
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(Effect.mapError(failed("The bot's scheduled tasks could not be read.", id)));
        yield* Effect.forEach(
          tasks.filter((task) => task.botId === id),
          (task) => scheduledTasks.delete({ id: task.id }),
          { discard: true },
        ).pipe(Effect.mapError(failed("The bot's scheduled tasks could not be deleted.", id)));

        const tagged = yield* taggedThreads(id);
        yield* Effect.forEach(
          tagged,
          ({ threadId }) =>
            threads.dispatch({
              type: "thread.bot.set",
              commandId: CommandId.make(`bot-delete:${id}:${threadId}`),
              threadId: ThreadId.make(threadId),
              botId: null,
            }),
          { discard: true },
        ).pipe(Effect.mapError(failed("The bot's threads could not be untagged.", id)));

        yield* botStore.delete(id);
      },
    );

    return { create, update, delete: deleteBot } satisfies BotService["Service"];
  }),
);
