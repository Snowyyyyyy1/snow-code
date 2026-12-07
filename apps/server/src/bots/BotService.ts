import {
  type Bot,
  type BotCreateInput,
  botDispatchedTag,
  BotError,
  type BotId,
  botThreadTag,
  type BotUpdateInput,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  isRuntimeModeAbove,
  PRIVATE_BOT_MAX_RUNTIME_MODE,
  type ProjectId,
  type ProviderInteractionMode,
  type RunId,
  type RuntimeMode,
  type ScheduledTask,
  scheduledTaskThreadMode,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { deletePendingAttachment } from "../assets/AttachmentUpload.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as BotStore from "./BotStore.ts";
import * as BotThreads from "./BotThreads.ts";
import * as BotMemoryReview from "./BotMemoryReview.ts";
import * as BotTidy from "./BotTidy.ts";

export const BOT_MAIN_THREAD_RUNTIME_MODE: RuntimeMode = "auto";

export interface BotThreadLaunchInput {
  readonly bot: Bot;
  readonly commandId: CommandId;
  readonly title: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly initialMessage?: ThreadLaunchService.ThreadLaunchInitialMessage;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}

export interface BotThreadLaunchResult {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  /** The initial message's run, or null without one. */
  readonly runId: RunId | null;
}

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
    /**
     * Recreates missing main threads, gives every bot its memory tidy and review tasks once,
     * moves an older tidy task out of the main thread into new threads, and archives the bot's
     * idle one-off threads.
     */
    readonly maintain: Effect.Effect<void>;
    /** Ensures the bot has a live main thread in the current database, recreating it if missing. */
    readonly ensureMainThread: (id: BotId) => Effect.Effect<Bot, BotError>;
    /** Starts a thread as the bot: tagged, in its workspace, on the first available chain model. */
    readonly launchThread: (
      input: BotThreadLaunchInput,
    ) => Effect.Effect<BotThreadLaunchResult, BotError>;
  }
>()("t3/bots/BotService") {}

const PROPOSAL_TASK_STEPS = [
  "Daily check-in. Review recent work: your own recent threads (recall with no query), and the user's open threads and pull requests if your tools can see them.",
  "Then propose up to three next steps you could take, one line each with the reason.",
];

export const PROPOSAL_TASK_PROMPT = [
  ...PROPOSAL_TASK_STEPS,
  "Do not start any of them. Wait for the user to pick one. If nothing is worth proposing, call bot_end_quietly, then say so in one line.",
].join("\n");

/** Prompts earlier versions saved on proposal tasks; maintenance moves a task still holding one to the current prompt. */
export const LEGACY_PROPOSAL_TASK_PROMPTS = [
  [
    ...PROPOSAL_TASK_STEPS,
    "Do not start any of them. Wait for the user to pick one. If nothing is worth proposing, say so in one line.",
  ].join("\n"),
];

/** The id the primary bot's proposal task is saved under, so it is created at most once per bot. */
export const proposalTaskCommandId = (botId: BotId) => CommandId.make(`bot-proposals:${botId}`);

export const layer = Layer.effect(
  BotService,
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const { botsDir } = serverConfig;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    const sql = yield* SqlClient.SqlClient;
    const botStore = yield* BotStore.BotStore;
    const botThreads = yield* BotThreads.BotThreads;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    const archiveIdleScheduledThreads = yield* BotTidy.makeArchiveIdleScheduledThreads;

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

    const ensureOwnedTask = Effect.fn("BotService.ensureOwnedTask")(function* (
      bot: Bot,
      projectId: ProjectId,
      task: {
        readonly commandId: CommandId;
        readonly title: string;
        readonly prompt: string;
        readonly cron: string;
        readonly threadMode: "continue" | "new_thread";
      },
    ) {
      const { tasks } = yield* scheduledTasks.list();
      const id = ScheduledTaskService.scheduledTaskIdForCommand(task.commandId);
      if (tasks.some((existing) => existing.id === id)) return;
      const pick = yield* botThreads.pickModel({ chain: bot.modelChain, projectId });
      yield* scheduledTasks.upsert({
        commandId: task.commandId,
        title: task.title,
        prompt: task.prompt,
        enabled: true,
        // No time zone: the server's.
        schedule: { type: "cron", expression: task.cron },
        projectId,
        // With no thread of its own, a bot's continue task runs in the bot's main thread.
        threadMode: task.threadMode,
        workspaceStrategy: workspaceStrategy(bot.id),
        modelSelection: pick.selection,
        runtimeMode: "auto",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdBy: "user",
        creationSource: "server",
        botId: bot.id,
      });
    });

    // Removing primary keeps the task, and a task the user deleted stays deleted until the bot
    // becomes primary again.
    const ensureProposalTask = (bot: Bot, projectId: ProjectId) =>
      ensureOwnedTask(bot, projectId, {
        commandId: proposalTaskCommandId(bot.id),
        title: "Daily proposals",
        prompt: PROPOSAL_TASK_PROMPT,
        cron: "0 9 * * *",
        threadMode: "continue",
      }).pipe(
        Effect.mapError(
          (cause) =>
            new BotError({
              message: "The primary bot's daily proposal task could not be created.",
              cause,
            }),
        ),
      );

    // Once per bot each: a task the user deleted stays deleted.
    const ensureMemoryTasks = Effect.fn("BotService.ensureMemoryTasks")(
      function* (bot: Bot, projectId?: ProjectId) {
        const tasks = [
          {
            marker: BotTidy.TIDY_TASK_MARKER_FILE,
            commandId: BotTidy.tidyTaskCommandId(bot.id),
            title: "Weekly memory tidy",
            prompt: BotTidy.TIDY_TASK_PROMPT,
            cron: BotTidy.TIDY_TASK_CRON,
          },
          {
            marker: BotMemoryReview.REVIEW_TASK_MARKER_FILE,
            commandId: BotMemoryReview.reviewTaskCommandId(bot.id),
            title: "Memory review",
            prompt: BotMemoryReview.REVIEW_TASK_PROMPT,
            cron: BotMemoryReview.REVIEW_TASK_CRON,
          },
        ];
        for (const { marker, ...task } of tasks) {
          const markerPath = path.join(botsDir, bot.id, marker);
          if (yield* fs.exists(markerPath)) continue;
          // Each run gets its own thread, which a quiet end or idle-thread archiving later clears.
          yield* ensureOwnedTask(bot, projectId ?? (yield* scratchProject), {
            ...task,
            threadMode: "new_thread",
          });
          yield* fs.writeFileString(markerPath, "");
        }
      },
      Effect.mapError(
        (cause) =>
          new BotError({
            message: "The bot's memory tasks could not be created.",
            cause,
          }),
      ),
    );

    // Server-made tasks change with new versions: a tidy task made before tidies ran in new
    // threads ran in the bot's main thread, and a prompt an earlier version saved is replaced by
    // the current one. A prompt that matches no version we shipped was edited, and is kept.
    const upgradeSystemTasks = Effect.fn("BotService.upgradeSystemTasks")(function* (
      bot: Bot,
      tasks: ReadonlyArray<ScheduledTask>,
    ) {
      const systemTasks = [
        {
          id: ScheduledTaskService.scheduledTaskIdForCommand(proposalTaskCommandId(bot.id)),
          prompt: PROPOSAL_TASK_PROMPT,
          legacyPrompts: LEGACY_PROPOSAL_TASK_PROMPTS,
          runsInNewThreads: false,
        },
        {
          id: BotTidy.tidyTaskId(bot.id),
          prompt: BotTidy.TIDY_TASK_PROMPT,
          legacyPrompts: BotTidy.LEGACY_TIDY_TASK_PROMPTS,
          runsInNewThreads: true,
        },
      ];
      for (const system of systemTasks) {
        const task = tasks.find((candidate) => candidate.id === system.id);
        if (task === undefined) continue;
        const staleThreadMode =
          system.runsInNewThreads &&
          task.threadId === null &&
          scheduledTaskThreadMode(task) === "continue";
        const stalePrompt = system.legacyPrompts.includes(task.prompt);
        if (!staleThreadMode && !stalePrompt) continue;
        yield* scheduledTasks.upsert({
          id: task.id,
          requireExisting: true,
          title: task.title,
          prompt: stalePrompt ? system.prompt : task.prompt,
          enabled: task.enabled,
          schedule: task.schedule,
          projectId: task.projectId,
          ...(staleThreadMode ? { threadMode: "new_thread" as const } : {}),
          workspaceStrategy: task.workspaceStrategy,
          modelSelection: task.modelSelection,
          runtimeMode: task.runtimeMode,
          interactionMode: task.interactionMode,
          createdBy: task.createdBy,
          creationSource: task.creationSource,
        });
      }
    });

    // Maintenance retries the tasks, so a failure here never blocks the bot.
    const logMemoryTaskFailure = Effect.catchCause((cause: Cause.Cause<BotError>) =>
      Effect.logWarning("could not create a bot's memory tasks", { cause }),
    );

    const launchThread: BotService["Service"]["launchThread"] = Effect.fn(
      "BotService.launchThread",
    )(function* (input) {
      const { bot } = input;
      const projectId = yield* scratchProject;
      const pick = yield* botThreads.pickModel({ chain: bot.modelChain, projectId });
      const launched = yield* threadLaunch
        .launch({
          commandId: input.commandId,
          projectId,
          title: input.title,
          titleRenamed: true,
          modelSelection: pick.selection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          workspaceStrategy: workspaceStrategy(bot.id),
          tags: [botThreadTag(bot.id)],
          ...(input.initialMessage === undefined ? {} : { initialMessage: input.initialMessage }),
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new BotError({
                message: `A thread for bot ${bot.displayName} could not be created.`,
                botId: bot.id,
                cause,
              }),
          ),
        );
      const notice = BotThreads.modelFallbackNotice(pick);
      if (notice !== null) {
        yield* botThreads.postNotice({
          threadId: launched.threadId,
          key: "model-fallback",
          title: "Model fallback",
          message: notice,
        });
      }
      return {
        threadId: launched.threadId,
        projectId,
        runId:
          input.initialMessage === undefined ? null : (launched.projection.runs.at(-1)?.id ?? null),
      };
    });

    // Kept until the whole operation succeeds, so a retry can claim the same upload again.
    const discardAvatarUpload = (avatar: Bot["avatar"] | undefined) =>
      avatar?.kind === "image"
        ? deletePendingAttachment(avatar.assetId).pipe(
            Effect.provideService(ServerConfig.ServerConfig, serverConfig),
            Effect.provideService(FileSystem.FileSystem, fs),
          )
        : Effect.void;

    const mainThreadRuntimeMode = (bot: Pick<Bot, "private">): RuntimeMode =>
      bot.private && isRuntimeModeAbove(BOT_MAIN_THREAD_RUNTIME_MODE, PRIVATE_BOT_MAX_RUNTIME_MODE)
        ? PRIVATE_BOT_MAX_RUNTIME_MODE
        : BOT_MAIN_THREAD_RUNTIME_MODE;

    const createMainThread = Effect.fn("BotService.createMainThread")(function* (
      bot: Bot,
      commandId: CommandId,
    ) {
      yield* fs.makeDirectory(workspaceStrategy(bot.id).worktreePath, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new BotError({
              message: "The bot's workspace directory could not be created.",
              botId: bot.id,
              cause,
            }),
        ),
      );
      return yield* launchThread({
        bot,
        commandId,
        title: bot.displayName,
        runtimeMode: mainThreadRuntimeMode(bot),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdBy: "user",
        creationSource: "server",
      }).pipe(
        Effect.mapError(
          (cause) =>
            new BotError({
              message: "The bot's main thread could not be created.",
              botId: bot.id,
              cause,
            }),
        ),
      );
    });

    const create: BotService["Service"]["create"] = Effect.fn("BotService.create")(
      function* (input) {
        const projectId = yield* scratchProject;
        const bot = yield* botStore.create(input);
        return yield* Effect.gen(function* () {
          const { threadId } = yield* createMainThread(
            bot,
            CommandId.make(`bot-main-thread:${bot.id}`),
          );
          const saved = yield* botStore.update({ id: bot.id, mainThreadId: threadId });
          if (saved.primary) yield* ensureProposalTask(saved, projectId);
          yield* ensureMemoryTasks(saved, projectId).pipe(logMemoryTaskFailure);
          return saved;
        }).pipe(
          Effect.tapError(() => botStore.delete(bot.id).pipe(Effect.ignore)),
          Effect.tap(() => discardAvatarUpload(input.avatar)),
        );
      },
    );

    const failed = (message: string, botId: BotId) => (cause: unknown) =>
      new BotError({ message, botId, cause });

    const threadExists = (threadId: ThreadId, botId: BotId) =>
      sql<{ readonly threadId: string }>`
        SELECT thread_id AS "threadId"
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId} AND deleted_at IS NULL
        LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(failed("The bot's main thread could not be checked.", botId)),
      );

    // Per-bot single-flight so concurrent callers share one main-thread heal instead of racing.
    const inFlightMainThreadHeals = new Map<BotId, Deferred.Deferred<Bot, BotError>>();

    const ensureMainThread: BotService["Service"]["ensureMainThread"] = Effect.fn(
      "BotService.ensureMainThread",
    )(function* (id) {
      const candidate = yield* Deferred.make<Bot, BotError>();
      const existing = inFlightMainThreadHeals.get(id);
      if (existing !== undefined) return yield* Deferred.await(existing);
      inFlightMainThreadHeals.set(id, candidate);
      return yield* Effect.gen(function* () {
        const bot = yield* botStore.get(id);
        if (bot.mainThreadId !== null && (yield* threadExists(bot.mainThreadId, bot.id))) {
          return bot;
        }
        const healId = yield* random.uuidV7();
        const { threadId } = yield* createMainThread(
          bot,
          CommandId.make(`bot-main-thread-heal:${bot.id}:${healId}`),
        );
        const saved = yield* botStore.update({ id: bot.id, mainThreadId: threadId });
        yield* Effect.logInfo("recreated missing main thread for bot", {
          botId: bot.id,
          previousMainThreadId: bot.mainThreadId,
          mainThreadId: threadId,
        });
        return saved;
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (inFlightMainThreadHeals.get(id) === candidate) {
              inFlightMainThreadHeals.delete(id);
            }
          }).pipe(Effect.andThen(Deferred.done(candidate, exit))),
        ),
      );
    });

    const taggedThreads = (id: BotId) =>
      sql<{
        readonly threadId: string;
        readonly title: string;
        readonly runtimeMode: RuntimeMode;
        readonly hasBotTag: number;
        readonly hasDispatchedTag: number;
      }>`
        SELECT
          t.thread_id AS "threadId",
          t.title,
          t.runtime_mode AS "runtimeMode",
          MAX(CASE WHEN tag.value = ${botThreadTag(id)} THEN 1 ELSE 0 END) AS "hasBotTag",
          MAX(CASE WHEN tag.value = ${botDispatchedTag(id)} THEN 1 ELSE 0 END) AS "hasDispatchedTag"
        FROM orchestration_v2_projection_threads AS t
        JOIN json_each(t.payload_json, '$.tags') AS tag
        WHERE t.deleted_at IS NULL
          AND tag.value IN (${botThreadTag(id)}, ${botDispatchedTag(id)})
        GROUP BY t.thread_id, t.title, t.runtime_mode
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
        yield* discardAvatarUpload(input.avatar);
        yield* ensureMemoryTasks(saved).pipe(logMemoryTaskFailure);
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
          ({ threadId, hasBotTag, hasDispatchedTag }) =>
            Effect.gen(function* () {
              if (hasBotTag === 1) {
                yield* threads.dispatch({
                  type: "thread.bot.set",
                  commandId: CommandId.make(`bot-delete:${id}:${threadId}`),
                  threadId: ThreadId.make(threadId),
                  botId: null,
                });
              }
              if (hasDispatchedTag === 1) {
                yield* threads.dispatch({
                  type: "thread.tag.set",
                  commandId: CommandId.make(`bot-delete-dispatched:${id}:${threadId}`),
                  threadId: ThreadId.make(threadId),
                  tag: botDispatchedTag(id),
                  tagged: false,
                });
              }
            }),
          { discard: true },
        ).pipe(Effect.mapError(failed("The bot's threads could not be untagged.", id)));

        yield* botStore.delete(id);
      },
    );

    // Older versions gave project threads launched from a bot's main thread `bot:<id>` instead
    // of `bot-dispatched:<id>`. Move only those MCP-launched top-level threads over, leaving
    // the main thread, group chats, scheduled runs, consults and subagents alone.
    const migrateLegacyDispatchedThreads = Effect.fn("BotService.migrateLegacyDispatchedThreads")(
      function* (bot: Bot) {
        if (bot.mainThreadId === null) return;
        const rows = yield* sql<{
          readonly threadId: string;
          readonly hasDispatchedTag: number;
          readonly firstMessageId: string | null;
          readonly firstSenderThreadId: string | null;
          readonly firstScheduledTaskId: string | null;
        }>`
          SELECT
            threads.thread_id AS "threadId",
            EXISTS (
              SELECT 1 FROM json_each(threads.payload_json, '$.tags') AS dt
              WHERE dt.value = ${botDispatchedTag(bot.id)}
            ) AS "hasDispatchedTag",
            (
              SELECT messages.message_id
              FROM orchestration_v2_projection_messages AS messages
              WHERE messages.thread_id = threads.thread_id
              ORDER BY messages.created_at, messages.message_id
              LIMIT 1
            ) AS "firstMessageId",
            (
              SELECT json_extract(messages.payload_json, '$.senderThreadId')
              FROM orchestration_v2_projection_messages AS messages
              WHERE messages.thread_id = threads.thread_id
              ORDER BY messages.created_at, messages.message_id
              LIMIT 1
            ) AS "firstSenderThreadId",
            (
              SELECT json_extract(messages.payload_json, '$.scheduledTaskId')
              FROM orchestration_v2_projection_messages AS messages
              WHERE messages.thread_id = threads.thread_id
              ORDER BY messages.created_at, messages.message_id
              LIMIT 1
            ) AS "firstScheduledTaskId"
          FROM orchestration_v2_projection_threads AS threads
          WHERE threads.deleted_at IS NULL
            AND threads.thread_id != ${bot.mainThreadId}
            AND json_extract(threads.payload_json, '$.creationSource') = 'mcp'
            AND json_extract(threads.payload_json, '$.lineage.parentThreadId') IS NULL
            AND json_extract(threads.payload_json, '$.delegatedFrom') IS NULL
            AND EXISTS (
              SELECT 1 FROM json_each(threads.payload_json, '$.tags') AS tag
              WHERE tag.value = ${botThreadTag(bot.id)}
            )
            AND NOT EXISTS (
              SELECT 1 FROM json_each(threads.payload_json, '$.tags') AS g
              WHERE g.value LIKE 'bot-group:%'
            )
          ORDER BY threads.thread_id
        `.pipe(NodeSqliteClient.readOnly);
        const legacy = rows.filter(
          (row) =>
            row.firstSenderThreadId === bot.mainThreadId &&
            row.firstScheduledTaskId === null &&
            row.firstMessageId !== null &&
            !row.firstMessageId.startsWith("bot-relay:") &&
            !row.firstMessageId.startsWith("bot-group:"),
        );
        yield* Effect.forEach(
          legacy,
          ({ threadId: rawThreadId, hasDispatchedTag }) => {
            const threadId = ThreadId.make(rawThreadId);
            return Effect.gen(function* () {
              if (hasDispatchedTag === 0) {
                yield* threads.dispatch({
                  type: "thread.tag.set",
                  commandId: CommandId.make(`bot-migrate-dispatched-add:${bot.id}:${threadId}`),
                  threadId,
                  tag: botDispatchedTag(bot.id),
                  tagged: true,
                });
              }
              yield* threads.dispatch({
                type: "thread.bot.set",
                commandId: CommandId.make(`bot-migrate-dispatched-clear:${bot.id}:${threadId}`),
                threadId,
                botId: null,
              });
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("could not migrate legacy dispatched bot thread", {
                  botId: bot.id,
                  threadId,
                  cause,
                }),
              ),
            );
          },
          { discard: true },
        );
      },
    );

    const maintain: BotService["Service"]["maintain"] = Effect.gen(function* () {
      const bots = yield* botStore.list;
      if (bots.length === 0) return;
      const { tasks } = yield* scheduledTasks.list();
      yield* Effect.forEach(
        bots,
        (bot) =>
          ensureMainThread(bot.id).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("could not recreate a bot's missing main thread", {
                botId: bot.id,
                cause,
              }).pipe(Effect.as(bot)),
            ),
            Effect.flatMap((current) =>
              ensureMemoryTasks(current).pipe(
                logMemoryTaskFailure,
                Effect.andThen(
                  upgradeSystemTasks(current, tasks).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("could not upgrade a bot's server-made tasks", {
                        botId: current.id,
                        cause,
                      }),
                    ),
                  ),
                ),
                Effect.andThen(
                  migrateLegacyDispatchedThreads(current).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("could not migrate a bot's legacy dispatched threads", {
                        botId: current.id,
                        cause,
                      }),
                    ),
                  ),
                ),
                Effect.andThen(archiveIdleScheduledThreads(current, tasks)),
                Effect.catchCause((cause) =>
                  Effect.logWarning("could not archive a bot's idle scheduled threads", {
                    botId: current.id,
                    cause,
                  }),
                ),
              ),
            ),
          ),
        { discard: true },
      );
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("bot maintenance failed", { cause })),
      Effect.withSpan("BotService.maintain"),
    );

    return {
      create,
      update,
      delete: deleteBot,
      maintain,
      ensureMainThread,
      launchThread,
    } satisfies BotService["Service"];
  }),
);

/** Runs maintenance once the server is up, then daily. */
export const layerMaintenance = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* BotService;
    yield* forkParked(service.maintain.pipe(Effect.repeat(Schedule.spaced(Duration.days(1)))));
  }),
);
