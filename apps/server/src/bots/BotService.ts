import {
  type Bot,
  type BotCreateInput,
  BotError,
  type BotId,
  botThreadTag,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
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

export const BOT_MAIN_THREAD_RUNTIME_MODE: RuntimeMode = "auto";

export class BotService extends Context.Service<
  BotService,
  {
    /** Creates the bot and its main thread in its workspace; a bot whose thread fails is removed. */
    readonly create: (input: BotCreateInput) => Effect.Effect<Bot, BotError>;
    /** Deletes the bot's tasks and files and untags its threads, archived ones too; threads stay. */
    readonly delete: (id: BotId) => Effect.Effect<void, BotError>;
  }
>()("t3/bots/BotService") {}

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

    const create: BotService["Service"]["create"] = Effect.fn("BotService.create")(
      function* (input) {
        // The main thread works in the bot's own folder, which only a No project thread can hold.
        const { projectId } = yield* managedFolders.ensureScratchProject.pipe(
          Effect.mapError(
            (cause) =>
              new BotError({
                message: `A bot's main thread is a thread without a project. ${cause.message}`,
                cause,
              }),
          ),
        );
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
              workspaceStrategy: {
                type: "existing_worktree",
                worktreePath: path.join(botsDir, bot.id, "workspace"),
              },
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
          return yield* botStore.update({ id: bot.id, mainThreadId: threadId });
        }).pipe(Effect.tapError(() => botStore.delete(bot.id).pipe(Effect.ignore)));
      },
    );

    const failed = (message: string, botId: BotId) => (cause: unknown) =>
      new BotError({ message, botId, cause });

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

        const tagged = yield* sql<{ readonly threadId: string }>`
          SELECT DISTINCT t.thread_id AS "threadId"
          FROM orchestration_v2_projection_threads AS t
          JOIN json_each(t.payload_json, '$.tags') AS tag
          WHERE t.deleted_at IS NULL AND tag.value = ${botThreadTag(id)}
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(failed("The bot's threads could not be read.", id)),
        );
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

    return { create, delete: deleteBot } satisfies BotService["Service"];
  }),
);
