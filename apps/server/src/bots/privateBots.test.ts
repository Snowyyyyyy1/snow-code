import {
  type Bot,
  botDispatchedTag,
  BotId,
  botThreadTag,
  CommandId,
  type OrchestrationV2Command,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import type * as BotStore from "./BotStore.ts";
import {
  hiddenBots,
  isHiddenThread,
  launchRuntimeMode,
  PrivateBotFullAccessError,
  refusePrivateBotFullAccess,
} from "./privateBots.ts";

const secret = BotId.make("6f1c2a52-4c4e-4d8e-9a43-1b2f9d1c0a0a");
const other = BotId.make("6f1c2a52-4c4e-4d8e-9a43-1b2f9d1c0a0b");
const open = BotId.make("6f1c2a52-4c4e-4d8e-9a43-1b2f9d1c0a0c");
const bots = [
  { id: secret, private: true, displayName: "Diary" },
  { id: other, private: false, displayName: "Helper" },
  { id: open, private: false, displayName: "Open" },
];
const tagsOf = (botId: BotId) => [botThreadTag(botId)];
const dispatchedTagsOf = (botId: BotId) => [botDispatchedTag(botId)];

const visibleTo = (callerTags: ReadonlyArray<string> | undefined) => {
  const hidden = hiddenBots(bots, callerTags);
  return {
    secret: !isHiddenThread(hidden, tagsOf(secret)),
    secretDispatched: !isHiddenThread(hidden, dispatchedTagsOf(secret)),
    open: !isHiddenThread(hidden, tagsOf(open)),
    openDispatched: !isHiddenThread(hidden, dispatchedTagsOf(open)),
    plain: !isHiddenThread(hidden, []),
  };
};

const storeOf = (list: ReadonlyArray<(typeof bots)[number]>) =>
  ({
    list: Effect.succeed(list as unknown as ReadonlyArray<Bot>),
    get: (id: BotId) => {
      const bot = list.find((candidate) => candidate.id === id);
      return bot === undefined ? Effect.die("missing") : Effect.succeed(bot as unknown as Bot);
    },
  }) as unknown as BotStore.BotStore["Service"];

describe("private bots", () => {
  it("hide their threads and dispatched threads from every other bot and its dispatched threads", () => {
    assert.deepEqual(visibleTo(tagsOf(other)), {
      secret: false,
      secretDispatched: false,
      open: true,
      openDispatched: true,
      plain: true,
    });
    assert.deepEqual(visibleTo(dispatchedTagsOf(other)), {
      secret: false,
      secretDispatched: false,
      open: true,
      openDispatched: true,
      plain: true,
    });
  });

  it("stay visible to their own threads and dispatched threads", () => {
    assert.deepEqual(visibleTo(tagsOf(secret)), {
      secret: true,
      secretDispatched: true,
      open: true,
      openDispatched: true,
      plain: true,
    });
    assert.deepEqual(visibleTo(dispatchedTagsOf(secret)), {
      secret: true,
      secretDispatched: true,
      open: true,
      openDispatched: true,
      plain: true,
    });
  });

  it("stay visible to the user's threads, which have no bot", () => {
    assert.deepEqual(visibleTo([]), {
      secret: true,
      secretDispatched: true,
      open: true,
      openDispatched: true,
      plain: true,
    });
    assert.deepEqual(visibleTo(undefined), {
      secret: true,
      secretDispatched: true,
      open: true,
      openDispatched: true,
      plain: true,
    });
  });

  it("start new threads and dispatched threads no higher than auto", () => {
    assert.equal(launchRuntimeMode(bots, tagsOf(secret), "full-access"), "auto");
    assert.equal(launchRuntimeMode(bots, dispatchedTagsOf(secret), "full-access"), "auto");
    assert.equal(launchRuntimeMode(bots, tagsOf(secret), "approval-required"), "approval-required");
    assert.equal(launchRuntimeMode(bots, tagsOf(open), "full-access"), "full-access");
    assert.equal(launchRuntimeMode(bots, dispatchedTagsOf(open), "full-access"), "full-access");
    assert.equal(launchRuntimeMode(bots, [], "full-access"), "full-access");
  });

  it.effect("refuse any user command that leaves their thread in full access", () =>
    Effect.gen(function* () {
      const store = storeOf(bots);
      const threads: Record<string, { tags: ReadonlyArray<string>; runtimeMode: RuntimeMode }> = {
        "thread:full": { tags: [], runtimeMode: "full-access" },
        "thread:auto": { tags: [], runtimeMode: "auto" },
        "thread:secret": { tags: tagsOf(secret), runtimeMode: "auto" },
        "thread:secret-dispatched": { tags: dispatchedTagsOf(secret), runtimeMode: "auto" },
        "thread:open": { tags: tagsOf(open), runtimeMode: "auto" },
      };
      const check = (command: OrchestrationV2Command) =>
        refusePrivateBotFullAccess(
          store,
          (threadId) => Effect.succeed(threads[threadId] ?? null),
          command,
        ).pipe(
          Effect.as("allowed"),
          Effect.catchTags({ PrivateBotFullAccessError: (error) => Effect.succeed(error.message) }),
        );
      const commandId = CommandId.make("command:private-bots");
      const setBot = (threadId: string, botId: BotId | null) =>
        check({ type: "thread.bot.set", commandId, threadId: ThreadId.make(threadId), botId });
      const setMode = (threadId: string, runtimeMode: RuntimeMode) =>
        check({
          type: "thread.runtime-mode.set",
          commandId,
          threadId: ThreadId.make(threadId),
          runtimeMode,
        });

      assert.match(yield* setBot("thread:full", secret), /Diary is private/);
      assert.equal(yield* setBot("thread:auto", secret), "allowed");
      assert.equal(yield* setBot("thread:full", open), "allowed");
      assert.equal(yield* setBot("thread:full", null), "allowed");

      assert.match(yield* setMode("thread:secret", "full-access"), /Diary is private/);
      assert.match(yield* setMode("thread:secret-dispatched", "full-access"), /Diary is private/);
      assert.equal(yield* setMode("thread:secret", "approval-required"), "allowed");
      assert.equal(yield* setMode("thread:open", "full-access"), "allowed");

      const create = (tags: ReadonlyArray<string>) =>
        check({
          type: "thread.create",
          commandId,
          createdBy: "user",
          creationSource: "web",
          threadId: ThreadId.make("thread:new"),
          projectId: ProjectId.make("project:private-bots"),
          title: "New",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          tags,
        });
      assert.match(yield* create(tagsOf(secret)), /Diary is private/);
      assert.match(yield* create(dispatchedTagsOf(secret)), /Diary is private/);
      assert.equal(yield* create(tagsOf(open)), "allowed");
    }),
  );

  it("reaches the client as its own message, which names the bot", () => {
    const error = new PrivateBotFullAccessError({ botName: "Diary" });
    assert.match(error.message, /^Diary is private/);
    assert.equal(userFacingDispatchErrorMessage(error), error.message);
  });
});
