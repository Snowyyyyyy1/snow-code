import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type BotCreateInput,
  botThreadTag,
  EnvironmentId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as BotService from "../../../bots/BotService.ts";
import { BOT_SKILL_BODY_MAX_LENGTH, saveBotSkill } from "../../../bots/BotSkills.ts";
import * as BotStore from "../../../bots/BotStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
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

const callTools = Effect.fnUntraced(function* (input: {
  readonly threadId: ThreadId;
  readonly tags: ReadonlyArray<string>;
  readonly runtimeMode?: RuntimeMode;
}) {
  const toolkit = yield* BotsToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(BotsHandlers.layer)),
  );
  const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.succeed({
        ...liveThreadShell(
          threadId,
          input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode },
        ),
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
