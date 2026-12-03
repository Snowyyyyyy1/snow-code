import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type BotId,
  botThreadTag,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderInstanceId,
  type ScheduledTask,
  type ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";
import * as BotThreads from "./BotThreads.ts";

const SCRATCH_PROJECT = ProjectId.make("project:scratch");
const MAIN_THREAD = ThreadId.make("thread:bot-main");
const DEFAULT_MODEL = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

interface Harness {
  readonly launches: Ref.Ref<ReadonlyArray<ThreadLaunchService.ThreadLaunchInput>>;
  readonly commands: Ref.Ref<ReadonlyArray<OrchestrationV2ServerCommand>>;
  readonly notices: Ref.Ref<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly message: string }>
  >;
  readonly tasks: Ref.Ref<ReadonlyArray<Pick<ScheduledTask, "id" | "botId">>>;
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
  options: { readonly scratch?: "unavailable" } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-bot-service-" });
    const harness: Harness = {
      launches: yield* Ref.make<ReadonlyArray<ThreadLaunchService.ThreadLaunchInput>>([]),
      commands: yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]),
      notices: yield* Ref.make<
        ReadonlyArray<{ readonly threadId: ThreadId; readonly message: string }>
      >([]),
      tasks: yield* Ref.make<ReadonlyArray<Pick<ScheduledTask, "id" | "botId">>>([]),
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
          Ref.update(harness.launches, (all) => [...all, input]).pipe(
            Effect.as({ threadId: MAIN_THREAD } as never),
          ),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) =>
          Ref.update(harness.commands, (all) => [...all, command]).pipe(
            Effect.as({ storedEvents: [] } as never),
          ),
      }),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        list: () => Ref.get(harness.tasks).pipe(Effect.map((tasks) => ({ tasks }) as never)),
        delete: ({ id }) =>
          Ref.update(harness.tasks, (all) => all.filter((task) => task.id !== id)).pipe(
            Effect.as({ id }),
          ),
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

const insertThread = (input: {
  readonly id: string;
  readonly tags: ReadonlyArray<string>;
  readonly archived?: boolean;
  readonly deleted?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-12-01T00:00:00.000Z";
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (
        ${input.id}, 'project:any', 'Thread', 'codex', 'auto', 'default', ${at}, ${at},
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
              : command.type,
          ),
          ["thread:active -> null", "thread:archived -> null"],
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
});
