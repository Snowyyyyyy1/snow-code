import {
  type Bot,
  type BotId,
  BotMoveError,
  botMemoryReviewTaskId,
  EnvironmentId,
  type OrchestrationV2ThreadHandoff,
  type OrchestratorMcpImportedMessage,
  ProjectId,
  type ScheduledTask,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { MAX_BOT_BUNDLE_BYTES } from "./BotBundle.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";
import * as BotMove from "./BotMove.ts";
import { saveBotSkill } from "./BotSkills.ts";
import * as BotStore from "./BotStore.ts";

/** What one environment's threads and tasks look like to a move, kept in memory. */
interface FakeHost {
  readonly threads: Map<
    ThreadId,
    {
      handoff: OrchestrationV2ThreadHandoff | undefined;
      readonly messages: ReadonlyArray<OrchestratorMcpImportedMessage>;
      /** The bot whose `bot:` tag the thread carries. */
      readonly botId?: BotId;
    }
  >;
  readonly tasks: Map<string, ScheduledTask>;
  readonly busy: Set<BotId>;
  /** Bots whose main thread holds a queued message, which starts once the running turn ends. */
  readonly queued: Set<BotId>;
  imports: number;
}

type EnvServices =
  | BotMove.BotMove
  | BotStore.BotStore
  | BotMemoryStore.BotMemoryStore
  | ServerConfig.ServerConfig;

interface Env {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly host: FakeHost;
  readonly run: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, Exclude<R, EnvServices>>;
}

/** How the next sends over the fake link go wrong, in order. */
type Fault = "unreachable" | "lost-answer";

interface Network {
  readonly envs: Map<EnvironmentId, Env>;
  readonly faults: Array<Fault>;
}

const MAIN_MESSAGES: ReadonlyArray<OrchestratorMcpImportedMessage> = [
  { role: "user", text: "Remember that I like tea.", createdAt: "2026-12-07T01:00:00.000Z" },
  { role: "assistant", text: "Noted.", createdAt: "2026-12-07T01:00:05.000Z" },
];

const fakeHost = (): { host: FakeHost; service: BotMove.BotMoveHost["Service"] } => {
  const host: FakeHost = {
    threads: new Map(),
    tasks: new Map(),
    busy: new Set(),
    queued: new Set(),
    imports: 0,
  };
  const service = BotMove.BotMoveHost.of({
    busyThreads: (botId) =>
      Effect.sync(() => (host.busy.has(botId) ? [ThreadId.make(`thread:busy:${botId}`)] : [])),
    stopTurns: (botId) =>
      Effect.sync(() => {
        const moving = [...host.threads.values()].some(
          (thread) => thread.handoff?.state === "departing",
        );
        // A thread on its way out starts nothing more, as the orchestrator does.
        if (host.queued.delete(botId) && !moving) return;
        host.busy.delete(botId);
      }),
    conversation: (threadId) => Effect.sync(() => host.threads.get(threadId)?.messages ?? []),
    markThreads: (input) =>
      Effect.sync(() => {
        const { home } = input;
        for (const [threadId, thread] of host.threads) {
          if (threadId !== input.mainThreadId && thread.botId !== input.botId) continue;
          if (input.state === "moved" && threadId === input.mainThreadId) {
            thread.handoff = {
              state: "departed",
              handoffId: home.moveId,
              environmentId: home.environmentId,
              label: home.label,
              threadId: input.destinationThreadId,
            };
          } else if (thread.handoff?.state !== "departed") {
            thread.handoff = {
              state: "departing",
              handoffId: home.moveId,
              environmentId: home.environmentId,
              label: home.label,
            };
          }
        }
      }),
    releaseThreads: (botId) =>
      Effect.sync(() => {
        for (const thread of host.threads.values()) {
          if (thread.botId === botId && thread.handoff?.state === "departing") {
            thread.handoff = undefined;
          }
        }
      }),
    tasks: (botId) =>
      Effect.sync(() => [...host.tasks.values()].filter((task) => task.botId === botId)),
    pauseTasks: (paused) =>
      Effect.sync(() => {
        for (const task of paused) {
          const stored = host.tasks.get(task.id);
          if (stored !== undefined) host.tasks.set(task.id, { ...stored, enabled: false });
        }
      }),
    importMainThread: (input) =>
      Effect.sync(() => {
        const threadId = ThreadId.make(`thread:import:${input.moveId}`);
        if (!host.threads.has(threadId)) {
          host.imports += 1;
          host.threads.set(threadId, { handoff: undefined, messages: input.messages });
        }
        return threadId;
      }),
    dropThread: (threadId) => Effect.sync(() => void host.threads.delete(threadId)),
    createTasks: (input) =>
      Effect.sync(() => {
        for (const moved of input.tasks) {
          host.tasks.set(moved.id, task(moved.id, input.bot.id, { ...moved }));
        }
        return [];
      }),
  });
  return { host, service };
};

const fakePeer = (here: () => Env, network: Network): BotMove.BotMovePeer["Service"] => ({
  here: Effect.sync(() => here().id),
  reach: (environmentId) => {
    const env = network.envs.get(environmentId);
    return env === undefined
      ? Effect.fail(new BotMoveError({ reason: "no_link", message: "Not linked." }))
      : Effect.succeed(env.label);
  },
  send: (input) =>
    Effect.gen(function* () {
      const fault = network.faults.shift();
      if (fault === "unreachable") {
        return yield* new BotMove.BotArrivalFailure({
          uncertain: false,
          reason: "offline",
          message: "The upload never got there.",
        });
      }
      const target = network.envs.get(input.environmentId);
      if (target === undefined) return yield* Effect.die("no such environment");
      const { sha256, ...arrival } = input.arrival;
      const source = here();
      const result = yield* target
        .run(
          Effect.flatMap(BotMove.BotMove, (moves) =>
            moves.arrive(
              { ...arrival, bundle: { attachmentId: "pending", sha256 } },
              input.bundle,
              {
                environmentId: source.id,
                label: source.label,
                runtimeMode: "auto",
                interactionMode: "default",
                linkOrigin: undefined,
              },
            ),
          ),
        )
        .pipe(
          Effect.mapError(
            (error) =>
              new BotMove.BotArrivalFailure({
                uncertain: false,
                reason: error.reason === "conflict" ? "conflict" : "failed",
                message: error.message,
              }),
          ),
        );
      if (fault === "lost-answer") {
        return yield* new BotMove.BotArrivalFailure({
          uncertain: true,
          reason: "offline",
          message: "The answer was lost.",
        });
      }
      return result;
    }),
});

const makeEnv = Effect.fn("BotMoveTest.makeEnv")(function* (network: Network, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: `t3code-bot-move-${name}-` });
  const id = EnvironmentId.make(`env-${name}`);
  const { host, service } = fakeHost();
  let self: Env | undefined;
  const context: Context.Context<EnvServices> = yield* Layer.build(
    BotMove.layer.pipe(
      Layer.provideMerge(BotMemoryStore.layer),
      Layer.provideMerge(BotStore.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(BotMove.BotMoveHost, service),
          Layer.succeed(
            BotMove.BotMovePeer,
            fakePeer(() => self!, network),
          ),
        ),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
    ),
  );
  const env: Env = {
    id,
    label: name,
    host,
    run: (effect) => Effect.provide(effect, context) as never,
  };
  self = env;
  network.envs.set(id, env);
  return env;
});

const withNetwork = <A, E>(
  body: (input: {
    readonly a: Env;
    readonly b: Env;
    readonly network: Network;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const network: Network = { envs: new Map(), faults: [] };
    const a = yield* makeEnv(network, "laptop");
    const b = yield* makeEnv(network, "mini");
    return yield* body({ a, b, network });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const task = (id: string, botId: BotId, overrides: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id: ScheduledTaskId.make(id),
  title: "Morning briefing",
  prompt: "Brief me.",
  enabled: true,
  schedule: { type: "cron", expression: "0 8 * * *" },
  projectId: ProjectId.make("project-scratch"),
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex" as never, model: "gpt-5.4" },
  runtimeMode: "auto",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "server",
  createdAt: "2026-12-07T00:00:00.000Z",
  updatedAt: "2026-12-07T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
  botId,
  ...overrides,
});

/** A bot on `env` with a main thread, a memory, a skill, a workspace file and some tasks. */
const seedBot = (env: Env) =>
  env.run(
    Effect.gen(function* () {
      const bots = yield* BotStore.BotStore;
      const memories = yield* BotMemoryStore.BotMemoryStore;
      const { botsDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const created = yield* bots.create({ displayName: "Lumi", persona: "Direct." });
      const mainThreadId = ThreadId.make(`thread:main:${created.id}`);
      env.host.threads.set(mainThreadId, {
        handoff: undefined,
        messages: MAIN_MESSAGES,
        botId: created.id,
      });
      const bot = yield* bots.update({
        id: created.id,
        mainThreadId,
        toolPermissions: { shell: "allow" },
      });
      yield* memories.write(bot.id, {
        type: "user",
        slug: "likes-tea",
        name: "Likes tea",
        description: "Tea over coffee",
        body: "The user likes tea.",
      });
      yield* saveBotSkill(bot.id, {
        slug: "brief",
        description: "How to brief",
        body: "Three lines.",
      });
      yield* fs.writeFileString(path.join(botsDir, bot.id, "workspace", "notes.md"), "plans");
      for (const seeded of [
        task("scheduled-task:on", bot.id),
        task("scheduled-task:off", bot.id, { enabled: false }),
        task("scheduled-task:hook", bot.id, {
          schedule: { type: "webhook" } as never,
        }),
        task(botMemoryReviewTaskId(bot.id), bot.id),
      ]) {
        env.host.tasks.set(seeded.id, seeded);
      }
      return bot;
    }),
  );

const move = (env: Env, input: Parameters<BotMove.BotMove["Service"]["move"]>[0]) =>
  env.run(Effect.flatMap(BotMove.BotMove, (moves) => moves.move(input)));

const getBot = (env: Env, id: BotId) =>
  env.run(
    Effect.flatMap(BotStore.BotStore, (bots) =>
      Effect.map(bots.listAll, (all) => all.find((bot) => bot.id === id)),
    ),
  );

/** The bot once its move no longer is under way, as the store announces it. */
/** The bot once it matches `done`, as the store's changes report it. */
const botWhen = (env: Env, id: BotId, done: (bot: Bot | undefined) => boolean) =>
  env.run(
    Effect.flatMap(BotStore.BotStore, (bots) =>
      bots.streamChanges.pipe(
        Stream.map((all) => all.find((bot) => bot.id === id)),
        Stream.filter(done),
        Stream.runHead,
        Effect.map(Option.getOrUndefined),
      ),
    ),
  );

const settledBot = (env: Env, id: BotId) =>
  botWhen(env, id, (bot) => bot?.home?.state !== "moving");

const runsHere = (env: Env, id: BotId) =>
  env.run(
    Effect.flatMap(BotStore.BotStore, (bots) =>
      Effect.map(bots.list, (all) => all.some((bot) => bot.id === id)),
    ),
  );

/** Every write a bot takes, as the user, an agent or a skill makes it, refused. */
const assertRefusesWrites = (env: Env, bot: Bot) =>
  Effect.gen(function* () {
    const refused = (name: string, error: { readonly _tag: string }) =>
      assert.equal(error._tag, "BotError", name);
    refused(
      "BotStore.update",
      yield* env.run(
        Effect.flip(
          Effect.flatMap(BotStore.BotStore, (bots) =>
            bots.update({ id: bot.id, persona: "Changed." }),
          ),
        ),
      ),
    );
    refused(
      "BotMemoryStore.write",
      yield* env.run(
        Effect.flip(
          Effect.flatMap(BotMemoryStore.BotMemoryStore, (memories) =>
            memories.write(bot.id, {
              type: "feedback",
              slug: "late",
              name: "Late",
              description: "Written after the move",
              body: "Lost if it landed.",
            }),
          ),
        ),
      ),
    );
    refused(
      "BotMemoryStore.delete",
      yield* env.run(
        Effect.flip(
          Effect.flatMap(BotMemoryStore.BotMemoryStore, (memories) =>
            memories.delete(bot.id, { type: "user", slug: "likes-tea" }),
          ),
        ),
      ),
    );
    refused(
      "saveBotSkill",
      yield* env.run(
        Effect.flip(saveBotSkill(bot.id, { slug: "late", description: "Late", body: "Late." })),
      ),
    );
  });

describe("BotMove", () => {
  it.effect("moves a bot there and back, leaving a read-only copy behind each time", () =>
    withNetwork(({ a, b }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const bot = yield* seedBot(a);
        const sourceThread = bot.mainThreadId!;
        const taskThread = ThreadId.make(`thread:task:${bot.id}`);
        a.host.threads.set(taskThread, { handoff: undefined, messages: [], botId: bot.id });

        const moved = yield* move(a, { id: bot.id, environmentId: b.id });
        assert.equal(moved.home?.state, "moved");
        assert.equal(moved.home?.label, "mini");
        assert.isUndefined(moved.home?.confirmingImport);

        // There: the bot runs, with its files, conversation and the tasks that can move.
        const arrived = (yield* getBot(b, bot.id))!;
        assert.isTrue(yield* runsHere(b, bot.id));
        assert.deepEqual(arrived.toolPermissions, {});
        assert.equal(arrived.arrivedFrom?.environmentId, a.id);
        const destinationThread = arrived.mainThreadId!;
        assert.deepEqual(b.host.threads.get(destinationThread)?.messages, MAIN_MESSAGES);
        const memories = yield* b.run(
          Effect.flatMap(BotMemoryStore.BotMemoryStore, (store) => store.list(bot.id)),
        );
        assert.deepEqual(
          memories.map((entry) => entry.slug),
          ["likes-tea"],
        );
        const bDir = yield* b.run(Effect.map(ServerConfig.ServerConfig, (c) => c.botsDir));
        assert.equal(
          yield* fs.readFileString(path.join(bDir, bot.id, "workspace", "notes.md")),
          "plans",
        );
        assert.isTrue(yield* fs.exists(path.join(bDir, bot.id, "skills", "brief", "SKILL.md")));
        assert.deepEqual(
          [...b.host.tasks.values()].map((entry) => [entry.id, entry.enabled]).toSorted(),
          [
            [botMemoryReviewTaskId(bot.id), true],
            ["scheduled-task:hook", true],
            ["scheduled-task:off", false],
            ["scheduled-task:on", true],
          ],
        );

        // Here: a copy that names where the bot went, takes no writes and runs no tasks.
        assert.isFalse(yield* runsHere(a, bot.id));
        assert.deepEqual(a.host.threads.get(sourceThread)?.handoff, {
          state: "departed",
          handoffId: moved.home!.moveId,
          environmentId: b.id,
          label: "mini",
          threadId: destinationThread,
        });
        // Its other threads stay here, held: no new turn, and their queues wait.
        assert.deepEqual(a.host.threads.get(taskThread)?.handoff, {
          state: "departing",
          handoffId: moved.home!.moveId,
          environmentId: b.id,
          label: "mini",
        });
        assert.isTrue([...a.host.tasks.values()].every((entry) => !entry.enabled));
        yield* assertRefusesWrites(a, moved);

        // It learns something there, then comes home.
        yield* b.run(
          Effect.flatMap(BotMemoryStore.BotMemoryStore, (store) =>
            store.write(bot.id, {
              type: "project",
              slug: "trip",
              name: "Trip",
              description: "Learned on the mini",
              body: "Kyoto in spring.",
            }),
          ),
        );
        const back = yield* move(b, { id: bot.id, environmentId: a.id });
        assert.equal(back.home?.state, "moved");
        assert.isTrue(yield* runsHere(a, bot.id));
        const home = (yield* getBot(a, bot.id))!;
        assert.isUndefined(home.home);
        // Back here, its held threads take turns again; the copy it left stays read-only.
        assert.isUndefined(a.host.threads.get(taskThread)?.handoff);
        assert.equal(a.host.threads.get(sourceThread)?.handoff?.state, "departed");
        // Its permissions here are this computer's, as they were.
        assert.deepEqual(home.toolPermissions, { shell: "allow" });
        const homeMemories = yield* a.run(
          Effect.flatMap(BotMemoryStore.BotMemoryStore, (store) => store.list(bot.id)),
        );
        assert.deepEqual(homeMemories.map((entry) => entry.slug).toSorted(), ["likes-tea", "trip"]);
        // Its tasks run here again, its memory review among them.
        for (const id of [
          "scheduled-task:on",
          "scheduled-task:hook",
          botMemoryReviewTaskId(bot.id),
        ]) {
          assert.isTrue(a.host.tasks.get(id)?.enabled, id);
        }
        assert.isFalse(a.host.tasks.get("scheduled-task:off")?.enabled);
        assert.isTrue([...b.host.tasks.values()].every((entry) => !entry.enabled));
        yield* assertRefusesWrites(b, back);
        // The copy the return replaced is kept beside the move, once.
        const aDir = yield* a.run(Effect.map(ServerConfig.ServerConfig, (c) => c.botsDir));
        assert.isTrue(
          yield* fs.exists(path.join(aDir, ".moves", back.home!.moveId, "previous", "bot.json")),
        );
      }),
    ),
  );

  it.effect("keeps the copy a return replaced only for the newest move, and for a week", () =>
    withNetwork(({ a, b }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const bot = yield* seedBot(a);
        const movesDir = path.join(
          yield* a.run(Effect.map(ServerConfig.ServerConfig, (c) => c.botsDir)),
          ".moves",
        );
        yield* move(a, { id: bot.id, environmentId: b.id });
        yield* move(b, { id: bot.id, environmentId: a.id });
        yield* move(a, { id: bot.id, environmentId: b.id });
        const back = yield* move(b, { id: bot.id, environmentId: a.id });
        assert.deepEqual(yield* fs.readDirectory(movesDir), [back.home!.moveId]);

        yield* TestClock.adjust(Duration.days(8));
        yield* a.run(Effect.flatMap(BotMove.BotMove, (moves) => moves.start_()));
        // The sweep's file work runs on the real clock, while the test clock stands still.
        const swept = yield* fs.readDirectory(movesDir).pipe(
          Effect.repeat({
            until: (names) => names.length === 0,
            schedule: Schedule.spaced(Duration.millis(10)),
          }),
          Effect.timeoutOption(Duration.seconds(5)),
          TestClock.withLive,
        );
        assert.deepEqual(Option.getOrUndefined(swept), []);
      }),
    ),
  );

  it.effect("drops the thread an arrival left halfway once the bot arrives by a later move", () =>
    withNetwork(({ a, b }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const bot = yield* seedBot(a);
        const stale = path.join(
          yield* b.run(Effect.map(ServerConfig.ServerConfig, (c) => c.botsDir)),
          ".moves",
          "bot-move-stale",
        );
        const staleThread = ThreadId.make("thread:import:stale");
        yield* fs.makeDirectory(path.join(stale, "incoming"), { recursive: true });
        yield* fs.writeFileString(
          path.join(stale, "arrival.json"),
          JSON.stringify({
            botId: bot.id,
            threadId: staleThread,
            startedAt: "1970-01-01T00:00:00.000Z",
          }),
        );
        b.host.threads.set(staleThread, { handoff: undefined, messages: [] });

        yield* TestClock.adjust(Duration.minutes(1));
        yield* move(a, { id: bot.id, environmentId: b.id });
        assert.isFalse(b.host.threads.has(staleThread));
        assert.isFalse(yield* fs.exists(stale));
        assert.isTrue(b.host.threads.has((yield* getBot(b, bot.id))!.mainThreadId!));
      }),
    ),
  );

  it.effect("refuses an environment it has no link to, and leaves the bot as it was", () =>
    withNetwork(({ a }) =>
      Effect.gen(function* () {
        const bot = yield* seedBot(a);
        const error = yield* move(a, {
          id: bot.id,
          environmentId: EnvironmentId.make("env-unknown"),
        }).pipe(Effect.flip);
        assert.equal(error._tag === "BotMoveError" ? error.reason : error._tag, "no_link");
        assert.isTrue(yield* runsHere(a, bot.id));
      }),
    ),
  );

  it.effect("waits for no turn unasked, and stops one when asked", () =>
    withNetwork(({ a, b }) =>
      Effect.gen(function* () {
        const bot = yield* seedBot(a);
        a.host.busy.add(bot.id);
        const error = yield* move(a, { id: bot.id, environmentId: b.id }).pipe(Effect.flip);
        assert.equal(error._tag === "BotMoveError" ? error.reason : error._tag, "busy");
        assert.isTrue(yield* runsHere(a, bot.id));
        assert.isUndefined(a.host.threads.get(bot.mainThreadId!)?.handoff);

        const moved = yield* move(a, { id: bot.id, environmentId: b.id, whenBusy: "stop" });
        assert.equal(moved.home?.state, "moved");
      }),
    ),
  );

  it.effect("stops a reply with a message queued behind it, and moves the bot", () =>
    withNetwork(({ a, b }) =>
      Effect.gen(function* () {
        const bot = yield* seedBot(a);
        a.host.busy.add(bot.id);
        a.host.queued.add(bot.id);

        const moved = yield* move(a, { id: bot.id, environmentId: b.id, whenBusy: "stop" });
        assert.equal(moved.home?.state, "moved");
        assert.isFalse(a.host.busy.has(bot.id));
      }),
    ),
  );

  it.effect("refuses a bot over the size limit, and it runs here again", () =>
    withNetwork(({ a, b }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const bot = yield* seedBot(a);
        const aDir = yield* a.run(Effect.map(ServerConfig.ServerConfig, (c) => c.botsDir));
        const big = path.join(aDir, bot.id, "workspace", "big.bin");
        yield* fs.writeFile(big, new Uint8Array());
        yield* fs.truncate(big, MAX_BOT_BUNDLE_BYTES + 1);

        const error = yield* move(a, { id: bot.id, environmentId: b.id }).pipe(Effect.flip);
        assert.equal(error._tag === "BotMoveError" ? error.reason : error._tag, "too_large");
        assert.isTrue(yield* runsHere(a, bot.id));
        assert.isUndefined(a.host.threads.get(bot.mainThreadId!)?.handoff);
        assert.isUndefined(yield* getBot(b, bot.id));
      }),
    ),
  );

  it.effect("runs the bot here again when the other side refuses or never got it", () =>
    withNetwork(({ a, b, network }) =>
      Effect.gen(function* () {
        const bot = yield* seedBot(a);
        network.faults.push("unreachable");
        const offline = yield* move(a, { id: bot.id, environmentId: b.id }).pipe(Effect.flip);
        assert.equal(offline._tag === "BotMoveError" ? offline.reason : offline._tag, "offline");
        assert.isTrue(yield* runsHere(a, bot.id));

        // The other side already runs a bot with this id: it is not replaced.
        yield* b.run(
          Effect.flatMap(BotStore.BotStore, (bots) =>
            bots.receive({ ...bot, mainThreadId: null, toolPermissions: {} }),
          ),
        );
        const conflict = yield* move(a, { id: bot.id, environmentId: b.id }).pipe(Effect.flip);
        assert.equal(
          conflict._tag === "BotMoveError" ? conflict.reason : conflict._tag,
          "conflict",
        );
        assert.isTrue(yield* runsHere(a, bot.id));
        assert.isUndefined(a.host.threads.get(bot.mainThreadId!)?.handoff);
        assert.isTrue([...a.host.tasks.values()].some((entry) => entry.enabled));
      }),
    ),
  );

  it.effect("keeps a bot moving when the answer is lost, and settles it on the next try", () =>
    withNetwork(({ a, b, network }) =>
      Effect.gen(function* () {
        const bot = yield* seedBot(a);
        network.faults.push("lost-answer");
        const moving = yield* move(a, { id: bot.id, environmentId: b.id });
        assert.equal(moving.home?.state, "moving");
        assert.isTrue(moving.home?.confirmingImport);
        assert.equal(moving.home?.lastError, "The answer was lost.");
        // Neither copy is the one that takes writes here until the move settles.
        yield* assertRefusesWrites(a, moving);
        assert.equal(b.host.imports, 1);

        yield* a.run(Effect.flatMap(BotMove.BotMove, (moves) => moves.start_()));
        yield* TestClock.adjust(Duration.seconds(30));
        const settled = (yield* settledBot(a, bot.id))!;
        assert.equal(settled.home?.state, "moved");
        assert.isUndefined(settled.home?.lastError);
        // The retry found the bot already there: one import, one main thread.
        assert.equal(b.host.imports, 1);
        const handoff = a.host.threads.get(bot.mainThreadId!)?.handoff;
        assert.equal(
          handoff?.state === "departed" ? handoff.threadId : undefined,
          (yield* getBot(b, bot.id))?.mainThreadId,
        );
      }),
    ),
  );

  it.effect("keeps a bot moving when a retry after a lost answer never gets there", () =>
    withNetwork(({ a, b, network }) =>
      Effect.gen(function* () {
        const bot = yield* seedBot(a);
        network.faults.push("lost-answer", "unreachable");
        yield* move(a, { id: bot.id, environmentId: b.id });
        // The lost answer hid an import that landed: the bot runs there now.
        assert.isTrue(yield* runsHere(b, bot.id));

        yield* a.run(Effect.flatMap(BotMove.BotMove, (moves) => moves.start_()));
        yield* TestClock.adjust(Duration.seconds(30));
        const retried = yield* botWhen(
          a,
          bot.id,
          (current) =>
            current?.home?.state !== "moving" ||
            current.home.lastError === "The upload never got there.",
        );
        // Running it here again would make two bots.
        assert.equal(retried?.home?.state, "moving");
        assert.isFalse(yield* runsHere(a, bot.id));

        yield* TestClock.adjust(Duration.seconds(30));
        assert.equal((yield* settledBot(a, bot.id))?.home?.state, "moved");
        assert.equal(b.host.imports, 1);
      }),
    ),
  );

  it.effect("resumes a move a restart cut short", () =>
    withNetwork(({ a, b }) =>
      Effect.gen(function* () {
        const bot = yield* seedBot(a);
        yield* a.run(
          Effect.flatMap(BotStore.BotStore, (bots) =>
            bots.setHome(bot.id, {
              state: "moving",
              moveId: "bot-move-restart",
              environmentId: b.id,
              label: "mini",
              since: "2026-12-07T00:00:00.000Z",
            }),
          ),
        );
        yield* a.run(Effect.flatMap(BotMove.BotMove, (moves) => moves.start_()));
        yield* TestClock.adjust(Duration.seconds(30));
        assert.equal((yield* settledBot(a, bot.id))?.home?.state, "moved");
        assert.isTrue(yield* runsHere(b, bot.id));
      }),
    ),
  );

  it.effect("keeps a stuck bot here when asked, but not one that already moved", () =>
    withNetwork(({ a, b, network }) =>
      Effect.gen(function* () {
        const bot = yield* seedBot(a);
        const keepHere = (env: Env) =>
          env.run(Effect.flatMap(BotMove.BotMove, (moves) => moves.keepHere(bot.id)));
        network.faults.push("lost-answer");
        yield* move(a, { id: bot.id, environmentId: b.id });
        const kept = yield* keepHere(a);
        assert.isUndefined(kept.home);
        assert.isTrue(yield* runsHere(a, bot.id));
        assert.isUndefined(a.host.threads.get(bot.mainThreadId!)?.handoff);
        // Idempotent: asking again changes nothing.
        assert.isUndefined((yield* keepHere(a)).home);

        // The mini took it meanwhile, so both run it now: the warning the user confirmed.
        assert.isTrue(yield* runsHere(b, bot.id));
        const back = yield* move(b, { id: bot.id, environmentId: a.id }).pipe(Effect.flip);
        assert.equal(back._tag === "BotMoveError" ? back.reason : back._tag, "conflict");

        yield* b.run(Effect.flatMap(BotStore.BotStore, (bots) => bots.delete(bot.id)));
        yield* move(a, { id: bot.id, environmentId: b.id });
        const refused = yield* keepHere(a).pipe(Effect.flip);
        assert.equal(refused._tag, "BotError");
      }),
    ),
  );

  it.effect("takes the same arrival twice as one, and checks where it came from", () =>
    withNetwork(({ a, b }) =>
      Effect.gen(function* () {
        const bot = yield* seedBot(a);
        const arrival = {
          moveId: "bot-move-direct",
          source: { environmentId: a.id, threadId: bot.mainThreadId! },
          bot: { ...bot, mainThreadId: null, toolPermissions: {} },
          messages: MAIN_MESSAGES,
          tasks: [],
        };
        const bundle = new TextEncoder().encode('T3BOT01\n\u0000\u0000\u0000\u000c{"files":[]}');
        const sha256 = yield* Effect.map(
          Effect.promise(() => crypto.subtle.digest("SHA-256", bundle)),
          (digest) => Buffer.from(digest).toString("hex"),
        );
        const arrive = (caller: EnvironmentId, hash = sha256) =>
          b.run(
            Effect.flatMap(BotMove.BotMove, (moves) =>
              moves.arrive(
                { ...arrival, bundle: { attachmentId: "pending", sha256: hash } },
                bundle,
                {
                  environmentId: caller,
                  label: "laptop",
                  runtimeMode: "auto",
                  interactionMode: "default",
                  linkOrigin: undefined,
                },
              ),
            ),
          );

        const stranger = yield* arrive(EnvironmentId.make("env-stranger")).pipe(Effect.flip);
        assert.equal(stranger.reason, "failed");
        const tampered = yield* arrive(a.id, "0".repeat(64)).pipe(Effect.flip);
        assert.equal(tampered.reason, "failed");
        assert.isUndefined(yield* getBot(b, bot.id));

        const first = yield* arrive(a.id);
        const second = yield* arrive(a.id);
        assert.deepEqual(second, { ...first, notices: [] });
        assert.equal(b.host.imports, 1);
      }),
    ),
  );

  it.effect("arrives as an ordinary bot where a primary bot already runs", () =>
    withNetwork(({ a, b }) =>
      Effect.gen(function* () {
        const bot = yield* seedBot(a);
        yield* a.run(
          Effect.flatMap(BotStore.BotStore, (bots) => bots.update({ id: bot.id, primary: true })),
        );
        yield* b.run(
          Effect.flatMap(BotStore.BotStore, (bots) =>
            Effect.flatMap(bots.create({ displayName: "Resident" }), (resident) =>
              bots.update({ id: resident.id, primary: true }),
            ),
          ),
        );
        yield* move(a, { id: bot.id, environmentId: b.id });
        assert.isFalse((yield* getBot(b, bot.id))!.primary);
      }),
    ),
  );
});

describe("a bot's copy that does not run here", () => {
  it.effect(
    "refuses every write while moving and once moved, and hides from lists once moved",
    () =>
      withNetwork(({ a, b }) =>
        Effect.gen(function* () {
          const bot = yield* seedBot(a);
          const setHome = (state: "moving" | "moved") =>
            a.run(
              Effect.flatMap(BotStore.BotStore, (bots) =>
                bots.setHome(bot.id, {
                  state,
                  moveId: "bot-move-guard",
                  environmentId: b.id,
                  label: "mini",
                  since: "2026-12-07T00:00:00.000Z",
                }),
              ),
            );
          for (const state of ["moving", "moved"] as const) {
            const shadow = yield* setHome(state);
            yield* assertRefusesWrites(a, shadow);
            assert.isFalse(yield* runsHere(a, bot.id));
            assert.isDefined(yield* getBot(a, bot.id));
          }
          // What was written before the move is all there is.
          const memories = yield* a.run(
            Effect.flatMap(BotMemoryStore.BotMemoryStore, (store) => store.list(bot.id)),
          );
          assert.deepEqual(
            memories.map((entry) => entry.slug),
            ["likes-tea"],
          );
          // A moving bot cannot be deleted from under its move; a moved copy can be removed.
          yield* setHome("moving");
          const deleting = yield* a
            .run(Effect.flatMap(BotStore.BotStore, (bots) => bots.delete(bot.id)))
            .pipe(Effect.flip);
          assert.equal(deleting._tag, "BotError");
          yield* setHome("moved");
          yield* a.run(Effect.flatMap(BotStore.BotStore, (bots) => bots.delete(bot.id)));
          assert.isUndefined(yield* getBot(a, bot.id));
        }),
      ),
  );
});
