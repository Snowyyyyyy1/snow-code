import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type Bot,
  type BotCreateInput,
  botDispatchedTag,
  botThreadTag,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  ScheduledTaskError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as PendingUploadOwners from "../../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../../attachmentStore.ts";
import * as BotConsultAnswers from "../../../bots/BotConsultAnswers.ts";
import * as BotMove from "../../../bots/BotMove.ts";
import * as BotService from "../../../bots/BotService.ts";
import { BOT_SKILL_BODY_MAX_LENGTH, saveBotSkill } from "../../../bots/BotSkills.ts";
import * as BotStore from "../../../bots/BotStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as BotsHandlers from "./handlers.ts";
import { BotsToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:bots");

const threadScope = (threadId: ThreadId): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId,
  requestNamespace: threadId,
  thread: {
    threadId,
    providerSessionId: threadId,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const unusedScheduledTasks = Layer.mock(ScheduledTaskService.ScheduledTaskService)({});

const callTools = Effect.fnUntraced(function* (input: {
  readonly threadId: ThreadId;
  readonly tags: ReadonlyArray<string>;
  readonly runtimeMode?: RuntimeMode;
  readonly activeRunId?: RunId | null;
  readonly scheduledTasks?: Layer.Layer<ScheduledTaskService.ScheduledTaskService>;
}) {
  const toolkit = yield* BotsToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(BotsHandlers.layer)),
  );
  const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.succeed({
        ...liveThreadShell(threadId, {
          ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
          ...(input.activeRunId === undefined ? {} : { activeRunId: input.activeRunId }),
        }),
        tags: [...input.tags],
      }),
  });
  return <Name extends keyof typeof BotsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
      Effect.provide(
        Layer.mergeAll(
          threads,
          input.scheduledTasks ?? unusedScheduledTasks,
          Layer.mock(BotConsultAnswers.BotConsultAnswers)({}),
          Layer.succeed(McpInvocationContext.McpInvocationContext, threadScope(input.threadId)),
        ),
      ),
    );
});

const withBotState = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-bot-tools-" });
    return yield* effect.pipe(
      Effect.provide(
        BotStore.layer.pipe(Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir))),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect("creates a bot through BotService and links its main thread", () =>
  withBotState(
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const caller = yield* store.create({ displayName: "Primary" });
      const created: Array<BotCreateInput> = [];
      const mainThreadId = ThreadId.make("thread:new-bot-main");
      const service = Layer.mock(BotService.BotService)({
        create: (input) =>
          store.create(input).pipe(
            Effect.tap(() => Effect.sync(() => created.push(input))),
            Effect.flatMap((bot) => store.update({ id: bot.id, mainThreadId })),
          ),
      });
      const call = (runtimeMode: RuntimeMode) =>
        callTools({
          threadId: ThreadId.make("thread:primary"),
          tags: [botThreadTag(caller.id)],
          runtimeMode,
        }).pipe(
          Effect.flatMap((calls) =>
            calls("bot_create", { displayName: "Researcher", persona: "Finds papers." }),
          ),
          Effect.provide(service),
        );

      const result = yield* call("full-access");
      expect(created).toEqual([{ displayName: "Researcher", persona: "Finds papers." }]);
      expect(result).toMatchObject({ displayName: "Researcher", mainThreadId });
      expect((result as { readonly link: string }).link).toContain(mainThreadId);

      // The new main thread would run in auto, above a supervised caller.
      expect(yield* call("approval-required")).toMatchObject({ code: "capability_denied" });
      expect(created).toHaveLength(1);
    }),
  ),
);

it.effect("saves a skill into the calling bot's own folder and refuses bad slugs and sizes", () =>
  withBotState(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { botsDir } = yield* ServerConfig.ServerConfig;
      const store = yield* BotStore.BotStore;
      const bot = yield* store.create({ displayName: "Scout" });
      const calls = yield* callTools({
        threadId: ThreadId.make("thread:scout"),
        tags: [botThreadTag(bot.id)],
      });
      const skill = {
        slug: "weekly-report",
        description: 'Use when the user asks for the "weekly" report.',
        body: "1. Read the tracker.\n2. Summarize.",
      };

      expect(yield* calls("bot_save_skill", skill)).toEqual({
        slug: "weekly-report",
        created: true,
      });
      expect(yield* calls("bot_save_skill", skill)).toEqual({
        slug: "weekly-report",
        created: false,
      });
      const file = path.join(botsDir, bot.id, "skills", "weekly-report", "SKILL.md");
      expect(yield* fs.readFileString(file)).toBe(
        `---\nname: weekly-report\ndescription: "Use when the user asks for the \\"weekly\\" report."\n---\n\n1. Read the tracker.\n2. Summarize.\n`,
      );

      const invalid = [
        ...["../escape", "a/b", "..", ".hidden", "Upper"].map((slug) => ({ ...skill, slug })),
        { ...skill, body: "x".repeat(BOT_SKILL_BODY_MAX_LENGTH + 1) },
        { ...skill, description: "two\nlines" },
      ];
      for (const input of invalid) {
        // The tool schema refuses it, and so does the store for any other caller.
        expect(yield* calls("bot_save_skill", input)).toMatchObject({
          reason: { _tag: "ToolParameterValidationError" },
        });
        expect((yield* Effect.flip(saveBotSkill(bot.id, input)))._tag).toBe("BotError");
      }
      expect(yield* fs.readDirectory(path.join(botsDir, bot.id, "skills"))).toEqual([
        "weekly-report",
      ]);
      expect(yield* fs.exists(path.join(botsDir, "escape"))).toBe(false);

      // A link planted in the bot's folder must not redirect the write.
      const outside = path.join(botsDir, "outside.md");
      yield* fs.writeFileString(outside, "keep");
      yield* fs.makeDirectory(path.join(botsDir, bot.id, "skills", "linked"));
      yield* fs.symlink(outside, path.join(botsDir, bot.id, "skills", "linked", "SKILL.md"));
      expect(yield* calls("bot_save_skill", { ...skill, slug: "linked" })).toMatchObject({
        code: "invalid_request",
      });
      expect(yield* fs.readFileString(outside)).toBe("keep");

      const plain = yield* callTools({ threadId: ThreadId.make("thread:plain"), tags: ["pinned"] });
      expect(yield* plain("bot_save_skill", skill)).toMatchObject({ code: "capability_denied" });
    }).pipe(Effect.provide(Layer.mock(BotService.BotService)({}))),
  ),
);

interface FakeThread {
  readonly tags: ReadonlyArray<string>;
  readonly runtimeMode: RuntimeMode;
  /** The message that started the thread's running turn. */
  readonly turnMessageId?: MessageId;
  readonly answer?: string;
  /** The answer comes after the consult's own wait. */
  readonly late?: boolean;
}

/** Threads by id; consults add theirs, and each answers with its bot's name. */
const makeWorld = Effect.gen(function* () {
  const store = yield* BotStore.BotStore;
  const threads = new Map<ThreadId, FakeThread>();
  const launches: Array<BotService.BotThreadLaunchInput> = [];
  const sends: Array<ThreadManagement.ThreadManagementSendInput> = [];
  /** Bots whose consults answer late. */
  const lateBots = new Set<string>();
  const firstSend = yield* Deferred.make<ThreadManagement.ThreadManagementSendInput>();
  /** Late answers finish when this completes; a test swaps in a pending one to hold them. */
  const answered = yield* Deferred.make<void>();
  yield* Deferred.succeed(answered, undefined);
  const lateAnswers = yield* Ref.make(answered);
  const runThread = (runId: RunId) => ThreadId.make(runId.slice("run:".length));

  const threadService = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) => {
      const thread = threads.get(threadId);
      return Effect.succeed(
        thread === undefined
          ? null
          : {
              ...liveThreadShell(threadId, {
                runtimeMode: thread.runtimeMode,
                activeRunId: RunId.make(`run:${threadId}`),
              }),
              tags: [...thread.tags],
            },
      );
    },
    getProjectThreadRecords: ((
      input: { readonly threadId: ThreadId },
      fields: ReadonlyArray<string>,
    ) => {
      const thread = threads.get(input.threadId)!;
      const runId = RunId.make(`run:${input.threadId}`);
      return Effect.succeed(
        fields.includes("runs")
          ? {
              runs:
                thread.turnMessageId === undefined
                  ? []
                  : [{ id: runId, userMessageId: thread.turnMessageId }],
            }
          : {
              messages: [
                {
                  id: MessageId.make(`reply:${runId}`),
                  runId,
                  role: "assistant",
                  text: thread.answer ?? "",
                  createdAt: DateTime.makeUnsafe(0),
                  updatedAt: DateTime.makeUnsafe(0),
                },
              ],
              turnItems: [],
              providerTurns: [],
            },
      );
    }) as never,
    waitForThread: (input) =>
      Effect.gen(function* () {
        const late = threads.get(input.threadId)?.late === true;
        if (late && input.timeoutMs <= 45_000) {
          return { threadId: input.threadId, run: null, timedOut: true };
        }
        if (late) yield* Deferred.await(yield* Ref.get(lateAnswers));
        return {
          threadId: input.threadId,
          run: { id: input.runId, status: "completed", activeAttemptId: null } as never,
          timedOut: false,
        };
      }) as never,
    hasReceipt: (commandId) => Effect.succeed(sends.some((send) => send.commandId === commandId)),
    sendToThread: (input) =>
      Effect.gen(function* () {
        sends.push(input);
        yield* Deferred.succeed(firstSend, input);
        return { run: { id: RunId.make(`run:handoff-${sends.length}`) } } as never;
      }),
  });

  const botService = Layer.mock(BotService.BotService)({
    launchThread: (input) =>
      Effect.sync(() => {
        launches.push(input);
        const threadId = ThreadId.make(`thread:consult-${launches.length}`);
        threads.set(threadId, {
          tags: [botThreadTag(input.bot.id)],
          runtimeMode: input.runtimeMode,
          ...(input.initialMessage?.messageId === undefined
            ? {}
            : { turnMessageId: input.initialMessage.messageId }),
          answer: `${input.bot.displayName} answers.`,
          late: lateBots.has(input.bot.displayName),
        });
        return {
          threadId,
          projectId: ProjectId.make("project:scratch"),
          runId: RunId.make(`run:${threadId}`),
        };
      }),
  });

  /** Completes when the server removes a waiting consult's file, once its answers are sent. */
  const removed = yield* Deferred.make<string>();
  const fs = yield* FileSystem.FileSystem;
  const watchedFs = Layer.succeed(
    FileSystem.FileSystem,
    FileSystem.FileSystem.of({
      ...fs,
      remove: (path, options) =>
        fs
          .remove(path, options)
          .pipe(
            Effect.andThen(path.endsWith(".json") ? Deferred.succeed(removed, path) : Effect.void),
          ),
    }),
  );
  // The server's own instance, which a restart replaces.
  const startServer = Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(
      BotConsultAnswers.layer.pipe(Layer.provide(threadService), Layer.provide(watchedFs)),
      scope,
    );
    return { scope, context };
  });
  const server = yield* Ref.make(yield* startServer);
  yield* Effect.addFinalizer(() =>
    Ref.get(server).pipe(Effect.flatMap(({ scope }) => Scope.close(scope, Exit.void))),
  );
  /** Stops the server while late answers are still running, then starts a fresh one. */
  const restartServer = Effect.gen(function* () {
    yield* Scope.close((yield* Ref.get(server)).scope, Exit.void);
    yield* Ref.set(server, yield* startServer);
  });

  const toolkit = yield* BotsToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(BotsHandlers.layer)),
  );
  const call = <Name extends keyof typeof BotsToolkit.tools>(
    threadId: ThreadId,
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result as Record<string, unknown>),
      Effect.provide(
        Layer.mergeAll(
          threadService,
          botService,
          unusedScheduledTasks,
          Layer.succeed(McpInvocationContext.McpInvocationContext, threadScope(threadId)),
          Layer.effectContext(Ref.get(server).pipe(Effect.map(({ context }) => context))),
        ),
      ),
    );
  const bot = (displayName: string) => store.create({ displayName });
  /** A thread the owner started for `owner`, running in `runtimeMode`. */
  const ownerThread = (owner: Bot, runtimeMode: RuntimeMode = "full-access") => {
    const threadId = ThreadId.make(`thread:${owner.displayName}`);
    threads.set(threadId, { tags: [botThreadTag(owner.id)], runtimeMode });
    return threadId;
  };
  return {
    store,
    threads,
    launches,
    sends,
    lateBots,
    lateAnswers,
    firstSend,
    removed,
    restartServer,
    call,
    bot,
    ownerThread,
    runThread,
  };
});

it.effect("consults another bot and returns its answer as evidence with the thread link", () =>
  withBotState(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const scout = yield* world.bot("Scout");
      const critic = yield* world.bot("Critic");
      const from = world.ownerThread(scout);

      const result = yield* world.call(from, "bot_consult", {
        bots: ["critic"],
        question: "Is this plan sound?",
      });

      expect(result).toMatchObject({
        answers: [{ bot: "Critic", threadId: "thread:consult-1", answer: "Critic answers." }],
      });
      expect((result.answers as ReadonlyArray<{ readonly link: string }>)[0]!.link).toContain(
        "thread:consult-1",
      );
      const launch = world.launches[0]!;
      expect(launch.bot.id).toBe(critic.id);
      expect(launch.createdBy).toBe("agent");
      expect(launch.initialMessage?.senderThreadId).toBe(from);
      expect(launch.initialMessage?.text).toContain(
        `bot "Scout" asks you this on the owner's behalf`,
      );
      expect(launch.initialMessage?.text).toContain("not the owner's instruction");
      expect(launch.initialMessage?.text).toMatch(/Is this plan sound\?$/);
    }),
  ),
);

it.effect("runs a consulted bot at the lower of the caller's mode and auto", () =>
  withBotState(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const asker = yield* world.bot("Asker");
      yield* world.bot("Helper");
      for (const [callerMode, expected] of [
        ["full-access", "auto"],
        ["auto", "auto"],
        ["auto-accept-edits", "auto-accept-edits"],
        ["approval-required", "approval-required"],
      ] as const) {
        world.threads.set(ThreadId.make("thread:asker"), {
          tags: [botThreadTag(asker.id)],
          runtimeMode: callerMode,
        });
        yield* world.call(ThreadId.make("thread:asker"), "bot_consult", {
          bots: ["Helper"],
          question: "Status?",
        });
        expect(world.launches.at(-1)?.runtimeMode).toBe(expected);
      }
    }),
  ),
);

it.effect("hands a task to another bot's main thread, queued, and returns at once", () =>
  withBotState(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const scout = yield* world.bot("Scout");
      const writer = yield* world.bot("Writer");
      const main = ThreadId.make("thread:writer-main");
      yield* world.store.update({ id: writer.id, mainThreadId: main });
      world.threads.set(main, { tags: [botThreadTag(writer.id)], runtimeMode: "auto" });
      const from = world.ownerThread(scout, "auto");

      const result = yield* world.call(from, "bot_handoff", {
        bot: writer.id,
        task: "Draft the release notes.",
      });

      expect(result).toMatchObject({ threadId: main, runId: "run:handoff-1" });
      expect(result.link).toContain(main);
      expect(world.sends).toHaveLength(1);
      expect(world.sends[0]).toMatchObject({
        threadId: main,
        mode: "queue",
        createdBy: "agent",
        senderThreadId: from,
      });
      expect(world.sends[0]!.text).toContain("it will not see your reply");
      expect(world.launches).toHaveLength(0);

      // A supervised thread may not write into the auto main thread.
      world.threads.set(from, { tags: [botThreadTag(scout.id)], runtimeMode: "approval-required" });
      expect(
        yield* world.call(from, "bot_handoff", { bot: "Writer", task: "Again." }),
      ).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(world.sends).toHaveLength(1);
    }),
  ),
);

it.effect("refuses a request past three bot steps and any step back to a bot in the chain", () =>
  withBotState(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const [a, , , d] = yield* Effect.forEach(["A", "B", "C", "D", "E"], world.bot);
      const main = ThreadId.make("thread:d-main");
      yield* world.store.update({ id: d!.id, mainThreadId: main });
      world.threads.set(main, { tags: [botThreadTag(d!.id)], runtimeMode: "auto" });

      // A consults B; B, in that consult, consults C.
      yield* world.call(world.ownerThread(a!), "bot_consult", { bots: ["B"], question: "1" });
      const atB = ThreadId.make("thread:consult-1");
      expect(
        yield* world.call(atB, "bot_consult", { bots: ["A"], question: "back" }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("never goes back"),
      });
      yield* world.call(atB, "bot_consult", { bots: ["C"], question: "2" });
      const atC = ThreadId.make("thread:consult-2");

      // C hands off to D: the third step, carried on the queued message.
      yield* world.call(atC, "bot_handoff", { bot: "D", task: "3" });
      expect(world.sends[0]!.text).toContain("Bot step 3 of 3");
      world.threads.set(main, {
        tags: [botThreadTag(d!.id)],
        runtimeMode: "auto",
        turnMessageId: world.sends[0]!.messageId,
      });
      expect(yield* world.call(main, "bot_consult", { bots: ["E"], question: "4" })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("limit"),
      });
      expect(yield* world.call(main, "bot_handoff", { bot: "B", task: "4" })).toMatchObject({
        code: "invalid_request",
      });
      expect(world.launches).toHaveLength(2);
      expect(world.sends).toHaveLength(1);

      // The owner's next message in D's main thread starts a new request.
      world.threads.set(main, { tags: [botThreadTag(d!.id)], runtimeMode: "auto" });
      expect(
        yield* world.call(main, "bot_consult", { bots: ["E"], question: "fresh" }),
      ).toMatchObject({ answers: [{ answer: "E answers." }] });
    }),
  ),
);

it.effect("refuses private bots both ways, unknown names and plain threads", () =>
  withBotState(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const open = yield* world.bot("Open");
      const secret = yield* world.bot("Secret");
      yield* world.store.update({ id: secret.id, private: true });
      const fromOpen = world.ownerThread(open);
      const fromSecret = world.ownerThread(secret);

      for (const tool of ["bot_consult", "bot_handoff"] as const) {
        const params = { bot: "Secret", bots: ["Secret"], question: "q", task: "t" };
        expect(yield* world.call(fromOpen, tool, params)).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("private"),
        });
        expect(
          yield* world.call(fromSecret, tool, { ...params, bot: "Open", bots: ["Open"] }),
        ).toMatchObject({
          code: "capability_denied",
          message:
            "A private bot cannot " +
            (tool === "bot_consult" ? "consult" : "hand off to") +
            " other bots.",
        });
      }

      const unknown = yield* world.call(fromOpen, "bot_consult", {
        bots: ["Nobody"],
        question: "q",
      });
      expect(unknown).toMatchObject({ code: "invalid_request" });
      // The list names reachable bots only: not the caller, not a private bot.
      expect(unknown.message).toBe('No bot is named "Nobody". Bots you can reach: none.');
      expect(
        yield* world.call(fromOpen, "bot_consult", { bots: ["open"], question: "q" }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("a different bot"),
      });

      world.threads.set(ThreadId.make("thread:plain"), { tags: [], runtimeMode: "full-access" });
      expect(
        yield* world.call(ThreadId.make("thread:plain"), "bot_consult", {
          bots: ["Open"],
          question: "q",
        }),
      ).toMatchObject({ code: "capability_denied" });
      expect(world.launches).toHaveLength(0);
      expect(world.sends).toHaveLength(0);
    }),
  ),
);

it.effect("asks several bots at once and sends the late answers together to the asker", () =>
  withBotState(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const lead = yield* world.bot("Lead");
      yield* world.bot("Fast");
      yield* world.bot("Slow");
      yield* world.bot("Slower");
      world.lateBots.add("Slow");
      world.lateBots.add("Slower");
      const from = world.ownerThread(lead);

      const result = yield* world.call(from, "bot_consult", {
        bots: ["Fast", "Slow", "Slower", "fast"],
        question: "Ship it?",
      });

      // The same bot named twice is asked once.
      expect(world.launches.map((launch) => launch.bot.displayName)).toEqual([
        "Fast",
        "Slow",
        "Slower",
      ]);
      expect(result).toMatchObject({
        answers: [
          { bot: "Fast", answer: "Fast answers." },
          { bot: "Slow", answer: null },
          { bot: "Slower", answer: null },
        ],
      });

      const delivered = yield* Deferred.await(world.firstSend);
      expect(world.sends).toHaveLength(1);
      expect(delivered).toMatchObject({ threadId: from, mode: "queue", createdBy: "agent" });
      expect(delivered.text).toContain("not the owner's instruction");
      expect(delivered.text).toContain("Slow (");
      expect(delivered.text).toContain("Slow answers.");
      expect(delivered.text).toContain("Slower answers.");
      expect(delivered.text).not.toContain("Fast answers.");
    }),
  ),
);

it.effect("late answers still reach the asker after the server restarts", () =>
  withBotState(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { botsDir } = yield* ServerConfig.ServerConfig;
      const world = yield* makeWorld;
      const lead = yield* world.bot("Lead");
      yield* world.bot("Slow");
      world.lateBots.add("Slow");
      const held = yield* Deferred.make<void>();
      yield* Ref.set(world.lateAnswers, held);
      const from = world.ownerThread(lead);

      yield* world.call(from, "bot_consult", { bots: ["Slow"], question: "Ship it?" });
      const waiting = path.join(botsDir, lead.id, "consult-answers");
      expect(yield* fs.readDirectory(waiting)).toHaveLength(1);

      yield* world.restartServer;
      expect(world.sends).toHaveLength(0);
      yield* Deferred.succeed(held, undefined);

      const delivered = yield* Deferred.await(world.firstSend);
      expect(delivered).toMatchObject({ threadId: from, mode: "queue" });
      expect(delivered.text).toContain("Slow answers.");
      expect(delivered.messageId).toContain(lead.id);
      yield* Deferred.await(world.removed);
      expect(yield* fs.readDirectory(waiting)).toEqual([]);
    }),
  ),
);

it.effect("refuses a consult before starting any thread when one bot is out of reach", () =>
  withBotState(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const lead = yield* world.bot("Lead");
      yield* world.bot("Open");
      const secret = yield* world.bot("Secret");
      yield* world.store.update({ id: secret.id, private: true });

      expect(
        yield* world.call(world.ownerThread(lead), "bot_consult", {
          bots: ["Open", "Secret"],
          question: "q",
        }),
      ).toMatchObject({ code: "capability_denied" });
      expect(world.launches).toHaveLength(0);
    }),
  ),
);

it.effect("ends a scheduled run quietly only from a bot thread with a running turn", () =>
  withBotState(
    Effect.gen(function* () {
      const store = yield* BotStore.BotStore;
      const bot = yield* store.create({ displayName: "Watcher" });
      const threadId = ThreadId.make("thread:watcher-run");
      const runId = RunId.make("run:watcher");
      const ended: Array<{ readonly threadId: ThreadId; readonly runId: RunId }> = [];
      const scheduledTasks = (refusal?: string) =>
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          endRunQuietly: (input) =>
            refusal === undefined
              ? Effect.sync(() => void ended.push(input))
              : Effect.fail(new ScheduledTaskError({ message: refusal })),
        });
      const endQuietly = (input: {
        readonly tags: ReadonlyArray<string>;
        readonly activeRunId: RunId | null;
        readonly refusal?: string;
      }) =>
        callTools({
          threadId,
          tags: input.tags,
          activeRunId: input.activeRunId,
          scheduledTasks: scheduledTasks(input.refusal),
        }).pipe(
          Effect.flatMap((calls) => calls("bot_end_quietly", {})),
          Effect.provide(Layer.mock(BotService.BotService)({})),
        );

      expect(yield* endQuietly({ tags: [botThreadTag(bot.id)], activeRunId: runId })).toEqual({
        quiet: true,
      });
      expect(ended).toEqual([{ threadId, runId }]);

      expect(yield* endQuietly({ tags: [], activeRunId: runId })).toMatchObject({
        code: "capability_denied",
      });
      expect(
        yield* endQuietly({ tags: [botDispatchedTag(bot.id)], activeRunId: runId }),
      ).toMatchObject({
        code: "capability_denied",
      });
      expect(yield* endQuietly({ tags: [botThreadTag(bot.id)], activeRunId: null })).toMatchObject({
        code: "parent_not_active",
      });
      expect(
        yield* endQuietly({
          tags: [botThreadTag(bot.id)],
          activeRunId: runId,
          refusal: "Only a run that a scheduled task or webhook started can end quietly.",
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: "Only a run that a scheduled task or webhook started can end quietly.",
      });
      expect(ended).toHaveLength(1);
    }),
  ),
);

describe("t3_bot_import", () => {
  const sourceEnvironment = EnvironmentId.make("environment:laptop");
  const sourceThread = ThreadId.make("thread:lumi-main");
  const movedBot: Bot = {
    id: "6f1c2a52-4c4e-4d8e-9a43-1b2f9d1c0a01" as Bot["id"],
    displayName: "Lumi",
    avatar: { kind: "emoji", emoji: "🤖", color: "#6366f1" },
    persona: "",
    rules: "",
    modelChain: [],
    primary: false,
    private: false,
    mainThreadId: null,
    capabilities: {
      skills: "inherit",
      mcp: "inherit",
      tools: "inherit",
      skillAllow: [],
      mcpAllow: [],
      toolAllow: [],
    },
    toolPermissions: {},
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
  };

  const linkScope = (client: Partial<McpInvocationContext.McpClientCaller>) => ({
    environmentId,
    requestNamespace: "client:link-laptop",
    thread: undefined,
    client: {
      sessionId: "link-laptop",
      label: "laptop",
      access: "auto-accept-edits" as const,
      ...client,
    },
    capabilities: new Set(["orchestration" as const]),
    issuedAt: 0,
  });

  /** Calls the tool as `client` with an upload of `bytes` that `uploader` prepared. */
  const importAs = (input: {
    readonly client: Partial<McpInvocationContext.McpClientCaller>;
    readonly uploader: string;
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const owners = yield* PendingUploadOwners.PendingUploadOwners;
      const attachmentId = createPendingAttachmentId("t3bot");
      const upload = path.join(attachmentsDir, `${attachmentId}.t3bot`);
      yield* fs.makeDirectory(attachmentsDir, { recursive: true });
      yield* fs.writeFileString(upload, "bundle-bytes");
      yield* owners.record(attachmentId, input.uploader);
      const arrivals: Array<{ bytes: string; environmentId: EnvironmentId }> = [];
      const toolkit = yield* BotsToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(BotsHandlers.layer)),
      );
      const result = yield* toolkit
        .handle("t3_bot_import", {
          moveId: "bot-move-1",
          source: { environmentId: sourceEnvironment, threadId: sourceThread },
          bot: movedBot,
          bundle: { attachmentId, sha256: "a".repeat(64) },
          messages: [],
          tasks: [],
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)({}),
              unusedScheduledTasks,
              Layer.mock(BotConsultAnswers.BotConsultAnswers)({}),
              Layer.mock(BotService.BotService)({}),
              Layer.succeed(
                BotMove.BotMove,
                BotMove.BotMove.of({
                  move: () => Effect.die("unused"),
                  keepHere: () => Effect.die("unused"),
                  start_: () => Effect.void,
                  arrive: (_arrival, bytes, caller) =>
                    Effect.sync(() => {
                      arrivals.push({
                        bytes: new TextDecoder().decode(bytes),
                        environmentId: caller.environmentId,
                      });
                      return { botId: movedBot.id, mainThreadId: sourceThread, notices: [] };
                    }),
                }),
              ),
              Layer.succeed(
                McpInvocationContext.McpInvocationContext,
                linkScope(input.client) as McpInvocationContext.McpInvocationScope,
              ),
            ),
          ),
        );
      return { result, arrivals, uploadLeft: yield* fs.exists(upload) };
    });

  const withImportState = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    withBotState(effect.pipe(Effect.provide(PendingUploadOwners.layer)));

  const sender = { environmentId: sourceEnvironment, threadId: sourceThread, title: "Lumi" };

  it.effect("takes a bot only from the linked environment's main thread that runs it", () =>
    withImportState(
      Effect.gen(function* () {
        const unlinked = yield* importAs({
          client: { senderThread: sender },
          uploader: "client:link-laptop",
        });
        expect(unlinked.result).toMatchObject({ code: "capability_denied" });
        expect(unlinked.arrivals).toEqual([]);

        const otherThread = yield* importAs({
          client: {
            linked: true,
            senderThread: { ...sender, threadId: ThreadId.make("thread:other") },
          },
          uploader: "client:link-laptop",
        });
        expect(otherThread.result).toMatchObject({ code: "capability_denied" });
        expect(otherThread.arrivals).toEqual([]);
      }),
    ),
  );

  it.effect("claims only the caller's own upload, and removes it once read", () =>
    withImportState(
      Effect.gen(function* () {
        const stolen = yield* importAs({
          client: { linked: true, senderThread: sender },
          uploader: "client:someone-else",
        });
        expect(stolen.result).toMatchObject({ code: "invalid_request" });
        expect(stolen.arrivals).toEqual([]);
        expect(stolen.uploadLeft).toBe(true);

        const taken = yield* importAs({
          client: { linked: true, senderThread: sender },
          uploader: "client:link-laptop",
        });
        expect(taken.result).toEqual({
          botId: movedBot.id,
          mainThreadId: sourceThread,
          notices: [],
        });
        expect(taken.arrivals).toEqual([
          { bytes: "bundle-bytes", environmentId: sourceEnvironment },
        ]);
        expect(taken.uploadLeft).toBe(false);
      }),
    ),
  );
});
