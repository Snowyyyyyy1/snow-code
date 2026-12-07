import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  botDispatchedTag,
  type BotId,
  botThreadTag,
  CommandId,
  type OrchestrationV2ServerCommand,
  ProjectId,
  MessageId,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";
import * as BotThreads from "./BotThreads.ts";
import * as BotMemoryReview from "./BotMemoryReview.ts";
import * as BotTidy from "./BotTidy.ts";

const SCRATCH_PROJECT = ProjectId.make("project:scratch");
const MAIN_THREAD = ThreadId.make("thread:bot-main");
const FIRST_RUN = RunId.make("run:first");
const DEFAULT_MODEL = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const BUSY_THREAD = ThreadId.make("thread:busy");

interface Harness {
  readonly launches: Ref.Ref<ReadonlyArray<ThreadLaunchService.ThreadLaunchInput>>;
  readonly commands: Ref.Ref<ReadonlyArray<OrchestrationV2ServerCommand>>;
  readonly notices: Ref.Ref<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly message: string }>
  >;
  readonly tasks: Ref.Ref<ReadonlyArray<Pick<ScheduledTask, "id"> & Partial<ScheduledTask>>>;
  readonly upserts: Ref.Ref<ReadonlyArray<ScheduledTaskUpsertInput>>;
}

const withService = <A, E>(
  body: (
    harness: Harness,
  ) => Effect.Effect<
    A,
    E,
    | BotService.BotService
    | BotStore.BotStore
    | ServerConfig.ServerConfig
    | SqlClient.SqlClient
    | FileSystem.FileSystem
    | Path.Path
  >,
  options: {
    readonly scratch?: "unavailable";
    readonly launch?: (
      input: ThreadLaunchService.ThreadLaunchInput,
      index: number,
    ) => Effect.Effect<ThreadId, SqlError.SqlError, SqlClient.SqlClient>;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sql = yield* SqlClient.SqlClient;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-bot-service-" });
    const harness: Harness = {
      launches: yield* Ref.make<ReadonlyArray<ThreadLaunchService.ThreadLaunchInput>>([]),
      commands: yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]),
      notices: yield* Ref.make<
        ReadonlyArray<{ readonly threadId: ThreadId; readonly message: string }>
      >([]),
      tasks: yield* Ref.make<ReadonlyArray<Pick<ScheduledTask, "id"> & Partial<ScheduledTask>>>([]),
      upserts: yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]),
    };
    const dependencies = Layer.mergeAll(
      BotStore.layer,
      Layer.succeed(
        BotThreads.BotThreads,
        BotThreads.BotThreads.of({
          get: () => Effect.succeed(null),
          pickModel: ({ chain }) =>
            Effect.succeed(
              BotThreads.pickFromChain(chain, DEFAULT_MODEL, (selection) =>
                selection.instanceId === "gone" ? "provider instance gone does not exist" : null,
              ),
            ),
          postNotice: ({ threadId, message }) =>
            Ref.update(harness.notices, (all) => [...all, { threadId, message }]),
        }),
      ),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        ensureScratchProject:
          options.scratch === "unavailable"
            ? Effect.fail(new ManagedProjectFolders.ScratchUnavailableError({ baseDir }))
            : Effect.succeed({ projectId: SCRATCH_PROJECT }),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Effect.gen(function* () {
            const index = yield* Ref.modify(harness.launches, (all) => [
              all.length,
              [...all, input],
            ]);
            const threadId =
              options.launch === undefined
                ? MAIN_THREAD
                : yield* options
                    .launch(input, index)
                    .pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
            return {
              threadId,
              projection: { runs: input.initialMessage === undefined ? [] : [{ id: FIRST_RUN }] },
            } as never;
          }),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) =>
          "threadId" in command && command.threadId === BUSY_THREAD
            ? Effect.fail(
                new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "The current session is still running background agents or commands.",
                }),
              )
            : Ref.update(harness.commands, (all) => [...all, command]).pipe(
                Effect.as({ storedEvents: [] } as never),
              ),
      }),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        list: () => Ref.get(harness.tasks).pipe(Effect.map((tasks) => ({ tasks }) as never)),
        delete: ({ id }) =>
          Ref.update(harness.tasks, (all) => all.filter((task) => task.id !== id)).pipe(
            Effect.as({ id }),
          ),
        upsert: (input) =>
          Effect.gen(function* () {
            yield* Ref.update(harness.upserts, (all) => [...all, input]);
            const id = input.id ?? ScheduledTaskService.scheduledTaskIdForCommand(input.commandId!);
            const stored = (yield* Ref.get(harness.tasks)).find((task) => task.id === id);
            yield* Ref.update(harness.tasks, (all) => [
              ...all.filter((task) => task.id !== id),
              {
                ...stored,
                ...input,
                id,
                threadId: input.threadId ?? stored?.threadId ?? null,
                ...(input.botId == null ? {} : { botId: input.botId }),
              } as Pick<ScheduledTask, "id"> & Partial<ScheduledTask>,
            ]);
            return {} as never;
          }),
      }),
    ).pipe(Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)));
    return yield* body(harness).pipe(
      Effect.provide(BotService.layer.pipe(Layer.provideMerge(dependencies))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SqlitePersistence.layerMemory),
    ),
  );

const upsertsFor = (
  upserts: Ref.Ref<ReadonlyArray<ScheduledTaskUpsertInput>>,
  commandId: ScheduledTaskUpsertInput["commandId"],
) =>
  Ref.get(upserts).pipe(Effect.map((all) => all.filter((input) => input.commandId === commandId)));

const insertThread = (input: {
  readonly id: string;
  readonly tags: ReadonlyArray<string>;
  readonly archived?: boolean;
  readonly deleted?: boolean;
  readonly runtimeMode?: RuntimeMode;
  readonly title?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-12-01T00:00:00.000Z";
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (
        ${input.id}, 'project:any', ${input.title ?? "Thread"}, 'codex',
        ${input.runtimeMode ?? "auto"}, 'default', ${at}, ${at},
        ${input.archived ? at : null}, ${input.deleted ? at : null},
        ${JSON.stringify({ tags: input.tags })}
      )
    `;
  });

describe("BotService", () => {
  it.effect("creates the bot's main thread in its workspace, tagged and in auto mode", () =>
    withService(({ launches, notices }) =>
      Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const store = yield* BotStore.BotStore;
        const { botsDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const bot = yield* service.create({
          displayName: "Scout",
          modelChain: [
            { instanceId: ProviderInstanceId.make("gone"), model: "retired" },
            { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-5-5" },
          ],
        });
        assert.equal(bot.mainThreadId, MAIN_THREAD);
        assert.equal((yield* store.get(bot.id)).mainThreadId, MAIN_THREAD);
        const workspace = path.join(botsDir, bot.id, "workspace");
        assert.isTrue(yield* fs.exists(workspace));
        const [launch] = yield* Ref.get(launches);
        assert.deepInclude(launch, {
          projectId: SCRATCH_PROJECT,
          title: "Scout",
          runtimeMode: "auto",
          tags: [botThreadTag(bot.id)],
          workspaceStrategy: { type: "existing_worktree", worktreePath: workspace },
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-haiku-5-5",
          },
        });
        assert.deepEqual(yield* Ref.get(notices), [
          {
            threadId: MAIN_THREAD,
            message:
              "Skipped retired (gone): provider instance gone does not exist.\nUsing claude-haiku-5-5 (claudeAgent).",
          },
        ]);
      }),
    ),
  );

  it.effect("launches another thread as the bot, with its tag, workspace, chain and message", () =>
    withService(({ launches, notices }) =>
      Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const { botsDir } = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const bot = yield* service.create({
          displayName: "Critic",
          modelChain: [
            { instanceId: ProviderInstanceId.make("gone"), model: "retired" },
            { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
          ],
        });
        const initialMessage = {
          messageId: MessageId.make("message:question"),
          senderThreadId: ThreadId.make("thread:asker"),
          text: "Is this sound?",
          attachments: [],
        };
        const launched = yield* service.launchThread({
          bot,
          commandId: CommandId.make("command:consult"),
          title: "Scout asks Critic",
          runtimeMode: "auto-accept-edits",
          interactionMode: "plan",
          initialMessage,
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.deepEqual(launched, {
          threadId: MAIN_THREAD,
          projectId: SCRATCH_PROJECT,
          runId: FIRST_RUN,
        });
        assert.deepInclude((yield* Ref.get(launches)).at(-1), {
          commandId: CommandId.make("command:consult"),
          projectId: SCRATCH_PROJECT,
          title: "Scout asks Critic",
          runtimeMode: "auto-accept-edits",
          interactionMode: "plan",
          tags: [botThreadTag(bot.id)],
          workspaceStrategy: {
            type: "existing_worktree",
            worktreePath: path.join(botsDir, bot.id, "workspace"),
          },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
          initialMessage,
          createdBy: "agent",
          creationSource: "mcp",
        });
        // Once for the main thread, once for this one.
        assert.lengthOf(yield* Ref.get(notices), 2);
      }),
    ),
  );

  it.effect("refuses a bot when threads without a project are off, and keeps nothing", () =>
    withService(
      ({ launches }) =>
        Effect.gen(function* () {
          const service = yield* BotService.BotService;
          const store = yield* BotStore.BotStore;
          const error = yield* service.create({ displayName: "Scout" }).pipe(Effect.flip);
          assert.equal(
            error.message,
            "A bot's main thread is a thread without a project. Threads without a project are not available on this environment.",
          );
          assert.deepEqual(yield* store.list, []);
          assert.deepEqual(yield* Ref.get(launches), []);
        }),
      { scratch: "unavailable" },
    ),
  );

  it.effect("delete untags every thread the bot had, archived too, and its tasks and files", () =>
    withService(({ commands, tasks }) =>
      Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const store = yield* BotStore.BotStore;
        const { botsDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const bot = yield* service.create({ displayName: "Scout" });
        const other = yield* service.create({ displayName: "Other" });
        yield* insertThread({ id: "thread:active", tags: ["pinned", botThreadTag(bot.id)] });
        yield* insertThread({
          id: "thread:dispatched",
          tags: [botDispatchedTag(bot.id), botThreadTag(other.id)],
        });
        yield* insertThread({
          id: "thread:archived",
          tags: [botThreadTag(bot.id)],
          archived: true,
        });
        yield* insertThread({ id: "thread:deleted", tags: [botThreadTag(bot.id)], deleted: true });
        yield* insertThread({ id: "thread:other", tags: [botThreadTag(other.id)] });
        const task = (id: string, botId?: BotId) => ({
          id: id as ScheduledTaskId,
          ...(botId === undefined ? {} : { botId }),
        });
        yield* Ref.set(tasks, [
          task("task:mine", bot.id),
          task("task:other", other.id),
          task("task:plain"),
        ]);

        yield* service.delete(bot.id);

        assert.deepEqual(
          (yield* Ref.get(commands)).map((command) =>
            command.type === "thread.bot.set"
              ? `${command.threadId} -> ${command.botId}`
              : command.type === "thread.tag.set"
                ? `${command.threadId} - ${command.tag}`
                : command.type,
          ),
          [
            "thread:active -> null",
            "thread:archived -> null",
            `thread:dispatched - ${botDispatchedTag(bot.id)}`,
          ],
        );
        assert.deepEqual(
          (yield* Ref.get(tasks)).map((entry) => entry.id),
          ["task:other", "task:plain"],
        );
        assert.isFalse(yield* fs.exists(path.join(botsDir, bot.id)));
        assert.deepEqual(
          (yield* store.list).map((entry) => entry.id),
          [other.id],
        );
      }),
    ),
  );

  it.effect("discards a picture upload once the bot is saved, and a retry still succeeds", () =>
    withService(() =>
      Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const { attachmentsDir, botsDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });
        const upload = Effect.fnUntraced(function* (uuid: string) {
          const id = `pending-${uuid}`;
          const file = path.join(attachmentsDir, `${id}.png`);
          yield* fs.writeFile(file, png);
          return { id, file };
        });

        const first = yield* upload("00000000-0000-4000-8000-000000000001");
        const bot = yield* service.create({
          displayName: "Pic",
          avatar: { kind: "image", assetId: first.id },
        });
        assert.isFalse(yield* fs.exists(first.file));
        assert.equal(bot.avatar.kind, "image");

        const second = yield* upload("00000000-0000-4000-8000-000000000002");
        const input = { id: bot.id, avatar: { kind: "image" as const, assetId: second.id } };
        const saved = yield* service.update(input);
        assert.isFalse(yield* fs.exists(second.file));
        assert.deepEqual((yield* service.update(input)).avatar, saved.avatar);
        assert.deepEqual(
          (yield* fs.readDirectory(path.join(botsDir, bot.id))).filter((name) =>
            name.startsWith("avatar-"),
          ),
          saved.avatar.kind === "image" ? [saved.avatar.assetId] : [],
        );
      }),
    ),
  );

  it.effect("a primary bot gets one daily proposal task in its main thread", () =>
    withService(({ upserts, tasks }) =>
      Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const { botsDir } = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const bot = yield* service.create({ displayName: "Lead", primary: true });
        const proposals = upsertsFor(upserts, BotService.proposalTaskCommandId(bot.id));

        const [task] = yield* proposals;
        assert.deepInclude(task, {
          commandId: BotService.proposalTaskCommandId(bot.id),
          prompt: BotService.PROPOSAL_TASK_PROMPT,
          enabled: true,
          schedule: { type: "cron", expression: "0 9 * * *" },
          projectId: SCRATCH_PROJECT,
          threadMode: "continue",
          workspaceStrategy: {
            type: "existing_worktree",
            worktreePath: path.join(botsDir, bot.id, "workspace"),
          },
          runtimeMode: "auto",
          botId: bot.id,
        });
        assert.isUndefined(task?.threadId);
        assert.include(BotService.PROPOSAL_TASK_PROMPT, "Do not start any of them");

        yield* service.update({ id: bot.id, primary: true, persona: "Plans the week." });
        yield* service.update({ id: bot.id, primary: false });
        assert.lengthOf(yield* proposals, 1);
        assert.isTrue(
          (yield* Ref.get(tasks)).some(
            (entry) =>
              entry.id ===
              ScheduledTaskService.scheduledTaskIdForCommand(
                BotService.proposalTaskCommandId(bot.id),
              ),
          ),
        );

        // Primary again: the task still exists, so it is not saved a second time.
        yield* service.update({ id: bot.id, primary: true });
        assert.lengthOf(yield* proposals, 1);
      }),
    ),
  );

  it.effect("an existing bot made primary gets the task, a plain bot never does", () =>
    withService(({ upserts }) =>
      Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const store = yield* BotStore.BotStore;
        const bot = yield* service.create({ displayName: "Scout" });
        const proposals = upsertsFor(upserts, BotService.proposalTaskCommandId(bot.id));
        yield* service.update({ id: bot.id, persona: "Quiet." });
        assert.deepEqual(yield* proposals, []);

        const updated = yield* service.update({ id: bot.id, primary: true });
        assert.isTrue(updated.primary);
        assert.isTrue((yield* store.get(bot.id)).primary);
        assert.deepEqual(
          (yield* proposals).map((input) => input.botId),
          [bot.id],
        );
      }),
    ),
  );

  it.effect(
    "every bot gets one weekly memory tidy task, and one the user deleted stays deleted",
    () =>
      withService(({ upserts, tasks }) =>
        Effect.gen(function* () {
          const service = yield* BotService.BotService;
          const { botsDir } = yield* ServerConfig.ServerConfig;
          const path = yield* Path.Path;
          const bot = yield* service.create({ displayName: "Scout" });
          const tidies = upsertsFor(upserts, BotTidy.tidyTaskCommandId(bot.id));

          const [task] = yield* tidies;
          assert.deepInclude(task, {
            prompt: BotTidy.TIDY_TASK_PROMPT,
            enabled: true,
            schedule: { type: "cron", expression: "0 4 * * 0" },
            projectId: SCRATCH_PROJECT,
            threadMode: "new_thread",
            workspaceStrategy: {
              type: "existing_worktree",
              worktreePath: path.join(botsDir, bot.id, "workspace"),
            },
            modelSelection: DEFAULT_MODEL,
            runtimeMode: "auto",
            botId: bot.id,
          });

          yield* service.update({ id: bot.id, persona: "Quiet." });
          yield* service.maintain;
          assert.lengthOf(yield* tidies, 1);

          yield* Ref.set(tasks, []);
          yield* service.update({ id: bot.id, persona: "Quieter." });
          yield* service.maintain;
          assert.lengthOf(yield* tidies, 1);
          assert.deepEqual(yield* Ref.get(tasks), []);
        }),
      ),
  );

  it.effect("maintenance moves a tidy task that ran in the main thread to new threads", () =>
    withService(({ upserts, tasks }) =>
      Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const bot = yield* service.create({ displayName: "Scout" });
        const proposal = BotService.proposalTaskCommandId(bot.id);
        yield* service.update({ id: bot.id, primary: true });
        // As tasks made before tidy runs had threads of their own were stored.
        yield* Ref.update(tasks, (all) =>
          all.map((task) =>
            task.id === BotTidy.tidyTaskId(bot.id)
              ? { ...task, threadMode: "continue" as const, title: "Renamed by the user" }
              : task,
          ),
        );
        yield* Ref.set(upserts, []);

        yield* service.maintain;
        yield* service.maintain;
        const moved = yield* Ref.get(upserts);
        assert.lengthOf(moved, 1);
        assert.deepInclude(moved[0], {
          id: BotTidy.tidyTaskId(bot.id),
          requireExisting: true,
          title: "Renamed by the user",
          prompt: BotTidy.TIDY_TASK_PROMPT,
          threadMode: "new_thread",
        });
        const proposalTask = (yield* Ref.get(tasks)).find(
          (task) => task.id === ScheduledTaskService.scheduledTaskIdForCommand(proposal),
        );
        assert.equal(proposalTask?.threadMode, "continue");
      }),
    ),
  );

  it.effect("maintenance moves prompts an earlier version saved to the current ones, once", () =>
    withService(({ upserts, tasks }) =>
      Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const stale = yield* service.create({ displayName: "Scout" });
        yield* service.update({ id: stale.id, primary: true });
        const edited = yield* service.create({ displayName: "Keeper" });
        const proposalId = (botId: typeof stale.id) =>
          ScheduledTaskService.scheduledTaskIdForCommand(BotService.proposalTaskCommandId(botId));
        // As earlier versions stored them: Scout's untouched, Keeper's tidy edited by the user.
        yield* Ref.update(tasks, (all) =>
          all.map((task) =>
            task.id === proposalId(stale.id)
              ? { ...task, prompt: BotService.LEGACY_PROPOSAL_TASK_PROMPTS[0]! }
              : task.id === BotTidy.tidyTaskId(stale.id)
                ? { ...task, prompt: BotTidy.LEGACY_TIDY_TASK_PROMPTS[0]! }
                : task.id === BotTidy.tidyTaskId(edited.id)
                  ? { ...task, prompt: "Tidy, but keep every entry about Rust." }
                  : task,
          ),
        );
        yield* Ref.set(upserts, []);

        yield* service.maintain;
        yield* service.maintain;
        const upgraded = yield* Ref.get(upserts);
        assert.sameMembers(
          upgraded.map((upsert) => upsert.id),
          [proposalId(stale.id), BotTidy.tidyTaskId(stale.id)],
        );
        const saved = yield* Ref.get(tasks);
        const promptOf = (id: string) => saved.find((task) => task.id === id)?.prompt;
        assert.equal(promptOf(proposalId(stale.id)), BotService.PROPOSAL_TASK_PROMPT);
        assert.equal(promptOf(BotTidy.tidyTaskId(stale.id)), BotTidy.TIDY_TASK_PROMPT);
        assert.equal(
          promptOf(BotTidy.tidyTaskId(edited.id)),
          "Tidy, but keep every entry about Rust.",
        );
        // The proposal task keeps running in the main thread.
        assert.notProperty(
          upgraded.find((upsert) => upsert.id === proposalId(stale.id)),
          "threadMode",
        );
        assert.include(BotService.PROPOSAL_TASK_PROMPT, "bot_end_quietly");
        assert.include(BotTidy.TIDY_TASK_PROMPT, "bot_end_quietly");
      }),
    ),
  );

  it.effect("every bot gets one hourly memory review task in new threads, made once", () =>
    withService(({ upserts }) =>
      Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const store = yield* BotStore.BotStore;
        const created = yield* service.create({ displayName: "Scout" });
        const older = yield* store.create({ displayName: "Older" });
        const reviewsOf = (botId: BotId) =>
          upsertsFor(upserts, BotMemoryReview.reviewTaskCommandId(botId));

        const [task] = yield* reviewsOf(created.id);
        assert.deepInclude(task, {
          prompt: BotMemoryReview.REVIEW_TASK_PROMPT,
          schedule: { type: "cron", expression: "23 * * * *" },
          threadMode: "new_thread",
          runtimeMode: "auto",
          botId: created.id,
        });
        assert.deepEqual(yield* reviewsOf(older.id), []);

        yield* service.maintain;
        yield* service.maintain;
        assert.lengthOf(yield* reviewsOf(created.id), 1);
        assert.lengthOf(yield* reviewsOf(older.id), 1);
      }),
    ),
  );

  it.effect("maintenance gives a bot made before tidy tasks its task, once", () =>
    withService(({ upserts }) =>
      Effect.gen(function* () {
        const service = yield* BotService.BotService;
        const store = yield* BotStore.BotStore;
        const bot = yield* store.create({ displayName: "Older" });
        const tidies = upsertsFor(upserts, BotTidy.tidyTaskCommandId(bot.id));
        assert.deepEqual(yield* tidies, []);

        yield* service.maintain;
        yield* service.maintain;
        assert.deepEqual(
          (yield* tidies).map((input) => input.botId),
          [bot.id],
        );
      }),
    ),
  );
  it.effect(
    "a bot made private moves its full-access threads to auto and names the busy ones",
    () =>
      withService(({ commands, notices }) =>
        Effect.gen(function* () {
          const service = yield* BotService.BotService;
          const bot = yield* service.create({ displayName: "Scout" });
          const other = yield* service.create({ displayName: "Other" });
          const tag = botThreadTag(bot.id);
          yield* insertThread({ id: "thread:full", tags: [tag], runtimeMode: "full-access" });
          yield* insertThread({
            id: "thread:dispatched-full",
            tags: [botDispatchedTag(bot.id)],
            runtimeMode: "full-access",
          });
          yield* insertThread({
            id: "thread:archived-full",
            tags: [tag],
            runtimeMode: "full-access",
            archived: true,
          });
          yield* insertThread({
            id: BUSY_THREAD,
            title: "Long build",
            tags: [tag],
            runtimeMode: "full-access",
          });
          yield* insertThread({ id: "thread:auto", tags: [tag], runtimeMode: "auto" });
          yield* insertThread({ id: "thread:ask", tags: [tag], runtimeMode: "approval-required" });
          yield* insertThread({
            id: "thread:other-full",
            tags: [botThreadTag(other.id)],
            runtimeMode: "full-access",
          });
          const modeChanges = Ref.get(commands).pipe(
            Effect.map((all) =>
              all.flatMap((command) =>
                command.type === "thread.runtime-mode.set"
                  ? [`${command.threadId} -> ${command.runtimeMode}`]
                  : [],
              ),
            ),
          );

          const saved = yield* service.update({ id: bot.id, private: true });

          assert.isTrue(saved.private);
          assert.sameMembers(yield* modeChanges, [
            "thread:full -> auto",
            "thread:dispatched-full -> auto",
            "thread:archived-full -> auto",
          ]);
          assert.deepEqual(yield* Ref.get(notices), [
            {
              threadId: MAIN_THREAD,
              message: [
                "Scout is private now, but these threads were running work and stayed in full access:",
                "- Long build",
                "Switch each one to Auto or lower when it finishes.",
              ].join("\n"),
            },
          ]);

          // Only the switch to private moves threads; saving a bot that is already private does not.
          yield* service.update({ id: bot.id, private: true, persona: "Quiet." });
          assert.lengthOf(yield* modeChanges, 3);
        }),
      ),
  );

  it.effect(
    "maintenance recreates missing, deleted, or null main threads without touching healthy ones or bot data",
    () =>
      withService(
        ({ launches }) =>
          Effect.gen(function* () {
            const service = yield* BotService.BotService;
            const store = yield* BotStore.BotStore;
            const { botsDir } = yield* ServerConfig.ServerConfig;
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;

            const dangling = yield* store.create({
              displayName: "Dangling",
              persona: "Keep this persona.",
              rules: "Keep these rules.",
              private: true,
            });
            yield* store.update({
              id: dangling.id,
              mainThreadId: ThreadId.make("thread:from-replaced-db"),
            });
            const memoryFile = path.join(botsDir, dangling.id, "memories", "note.md");
            yield* fs.writeFileString(memoryFile, "important memory");
            yield* fs.remove(path.join(botsDir, dangling.id, "workspace"), { recursive: true });

            const deleted = yield* store.create({ displayName: "DeletedMain" });
            const deletedMainId = ThreadId.make("thread:deleted-main");
            yield* store.update({ id: deleted.id, mainThreadId: deletedMainId });
            yield* insertThread({
              id: deletedMainId,
              tags: [botThreadTag(deleted.id)],
              deleted: true,
            });

            const nullMain = yield* store.create({ displayName: "NullMain" });

            const healthy = yield* store.create({ displayName: "Healthy" });
            const healthyMainId = ThreadId.make("thread:healthy-main");
            yield* store.update({ id: healthy.id, mainThreadId: healthyMainId });
            yield* insertThread({
              id: healthyMainId,
              tags: [botThreadTag(healthy.id)],
            });

            assert.equal(
              (yield* store.get(dangling.id)).mainThreadId,
              ThreadId.make("thread:from-replaced-db"),
            );

            yield* service.maintain;

            const healedDangling = yield* store.get(dangling.id);
            const healedDeleted = yield* store.get(deleted.id);
            const healedNull = yield* store.get(nullMain.id);
            const untouchedHealthy = yield* store.get(healthy.id);

            assert.equal(healedDangling.mainThreadId, ThreadId.make("thread:healed-0"));
            assert.equal(healedDangling.persona, "Keep this persona.");
            assert.equal(healedDangling.rules, "Keep these rules.");
            assert.isTrue(healedDangling.private);
            assert.equal(yield* fs.readFileString(memoryFile), "important memory");
            assert.isTrue(yield* fs.exists(path.join(botsDir, dangling.id, "workspace")));

            const persistedJson = JSON.parse(
              yield* fs.readFileString(path.join(botsDir, dangling.id, "bot.json")),
            ) as { readonly mainThreadId: string };
            assert.equal(persistedJson.mainThreadId, "thread:healed-0");

            assert.equal(healedDeleted.mainThreadId, ThreadId.make("thread:healed-1"));
            assert.equal(healedNull.mainThreadId, ThreadId.make("thread:healed-2"));
            assert.equal(untouchedHealthy.mainThreadId, healthyMainId);

            const firstPassLaunches = yield* Ref.get(launches);
            assert.lengthOf(firstPassLaunches, 3);
            assert.deepInclude(firstPassLaunches[0], {
              projectId: SCRATCH_PROJECT,
              title: "Dangling",
              runtimeMode: "auto",
              tags: [botThreadTag(dangling.id)],
              workspaceStrategy: {
                type: "existing_worktree",
                worktreePath: path.join(botsDir, dangling.id, "workspace"),
              },
            });

            // Second pass is a no-op because every bot now points to a live thread.
            yield* service.maintain;
            assert.lengthOf(yield* Ref.get(launches), 3);
          }),
        {
          launch: (input, index) =>
            Effect.gen(function* () {
              const id = ThreadId.make(`thread:healed-${index}`);
              yield* insertThread({
                id,
                tags: input.tags ?? [],
                runtimeMode: input.runtimeMode,
                title: input.title,
              });
              return id;
            }),
        },
      ),
  );

  it.effect("concurrent ensureMainThread calls for the same bot share a single launch", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const entered = yield* Deferred.make<void>();
      yield* withService(
        ({ launches }) =>
          Effect.gen(function* () {
            const service = yield* BotService.BotService;
            const store = yield* BotStore.BotStore;
            const bot = yield* store.create({ displayName: "Race" });
            yield* store.update({
              id: bot.id,
              mainThreadId: ThreadId.make("thread:missing"),
            });

            const first = yield* Effect.forkChild(service.ensureMainThread(bot.id));
            yield* Deferred.await(entered);
            const second = yield* Effect.forkChild(service.ensureMainThread(bot.id));
            yield* Deferred.succeed(gate, undefined);

            const [a, b] = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
            assert.equal(a.mainThreadId, ThreadId.make("thread:healed-0"));
            assert.equal(b.mainThreadId, ThreadId.make("thread:healed-0"));
            assert.lengthOf(yield* Ref.get(launches), 1);
          }),
        {
          launch: (input, index) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(gate);
              const id = ThreadId.make(`thread:healed-${index}`);
              yield* insertThread({
                id,
                tags: input.tags ?? [],
                runtimeMode: input.runtimeMode,
                title: input.title,
              });
              return id;
            }),
        },
      );
    }),
  );

  it.effect(
    "maintenance migrates legacy MCP-launched bot threads to bot-dispatched and leaves special threads alone",
    () =>
      withService(({ commands }) =>
        Effect.gen(function* () {
          const service = yield* BotService.BotService;
          const sql = yield* SqlClient.SqlClient;
          const bot = yield* service.create({ displayName: "Scout" });
          const mainId = bot.mainThreadId!;
          const at = "2026-12-01T00:00:00.000Z";

          const insertCase = (input: {
            readonly id: string;
            readonly tags: ReadonlyArray<string>;
            readonly creationSource: string;
            readonly parentThreadId?: string;
            readonly firstMessage?: {
              readonly id: string;
              readonly senderThreadId?: string;
              readonly scheduledTaskId?: string;
            };
          }) =>
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO orchestration_v2_projection_threads (
                  thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                  created_at, updated_at, archived_at, deleted_at, payload_json
                ) VALUES (
                  ${input.id}, 'project:any', ${input.id}, 'codex', 'auto', 'default',
                  ${at}, ${at}, NULL, NULL,
                  ${JSON.stringify({
                    tags: input.tags,
                    creationSource: input.creationSource,
                    ...(input.parentThreadId === undefined
                      ? {}
                      : { lineage: { parentThreadId: input.parentThreadId } }),
                  })}
                )
              `;
              if (input.firstMessage !== undefined) {
                yield* sql`
                  INSERT INTO orchestration_v2_projection_messages (
                    message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
                  ) VALUES (
                    ${input.firstMessage.id}, ${input.id}, NULL, NULL, 'user', 0, ${at}, ${at},
                    ${JSON.stringify({
                      createdBy: "agent",
                      ...(input.firstMessage.senderThreadId === undefined
                        ? {}
                        : { senderThreadId: input.firstMessage.senderThreadId }),
                      ...(input.firstMessage.scheduledTaskId === undefined
                        ? {}
                        : { scheduledTaskId: input.firstMessage.scheduledTaskId }),
                    })}
                  )
                `;
              }
            });

          // Should migrate: legacy project thread launched from bot main thread via MCP
          yield* insertCase({
            id: "thread:legacy-dispatched",
            tags: [botThreadTag(bot.id)],
            creationSource: "mcp",
            firstMessage: { id: "mcp:launch:1", senderThreadId: mainId },
          });
          // Must NOT migrate: bot_consult thread (bot-relay: message id)
          yield* insertCase({
            id: "thread:consult",
            tags: [botThreadTag(bot.id)],
            creationSource: "mcp",
            firstMessage: { id: "bot-relay:nonce-1", senderThreadId: mainId },
          });
          // Must NOT migrate: scheduled task thread
          yield* insertCase({
            id: "thread:scheduled",
            tags: [botThreadTag(bot.id)],
            creationSource: "mcp",
            firstMessage: {
              id: "msg:sched-1",
              senderThreadId: mainId,
              scheduledTaskId: "scheduled-task:1",
            },
          });
          // Must NOT migrate: group chat or group member thread
          yield* insertCase({
            id: "thread:group-member",
            tags: [botThreadTag(bot.id)],
            creationSource: "server",
            firstMessage: { id: "bot-group:g1" },
          });
          // Must NOT migrate: subagent thread
          yield* insertCase({
            id: "thread:subagent",
            tags: [botThreadTag(bot.id)],
            creationSource: "mcp",
            parentThreadId: mainId,
            firstMessage: { id: "msg:sub-1", senderThreadId: mainId },
          });
          // Must NOT migrate: user-created thread manually tagged with bot
          yield* insertCase({
            id: "thread:manual-user",
            tags: [botThreadTag(bot.id)],
            creationSource: "web",
            firstMessage: { id: "msg:user-1" },
          });

          yield* service.maintain;

          const dispatched = (yield* Ref.get(commands)).filter(
            (command) => command.type === "thread.tag.set" || command.type === "thread.bot.set",
          );
          assert.deepEqual(
            dispatched.map((command) =>
              command.type === "thread.tag.set"
                ? {
                    type: command.type,
                    threadId: command.threadId,
                    tag: command.tag,
                    tagged: command.tagged,
                  }
                : { type: command.type, threadId: command.threadId, botId: command.botId },
            ),
            [
              {
                type: "thread.tag.set",
                threadId: ThreadId.make("thread:legacy-dispatched"),
                tag: botDispatchedTag(bot.id),
                tagged: true,
              },
              {
                type: "thread.bot.set",
                threadId: ThreadId.make("thread:legacy-dispatched"),
                botId: null,
              },
            ],
          );
        }),
      ),
  );

  it.effect("maintenance logs and continues when recreating a missing main thread fails", () =>
    withService(
      ({ launches }) =>
        Effect.gen(function* () {
          const service = yield* BotService.BotService;
          const store = yield* BotStore.BotStore;
          const bot = yield* store.create({ displayName: "Blocked" });
          const missing = ThreadId.make("thread:missing");
          yield* store.update({ id: bot.id, mainThreadId: missing });

          yield* service.maintain;

          assert.equal((yield* store.get(bot.id)).mainThreadId, missing);
          assert.deepEqual(yield* Ref.get(launches), []);
        }),
      { scratch: "unavailable" },
    ),
  );
});
