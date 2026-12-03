import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type Bot, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as BotStore from "../BotStore.ts";
import * as BotChannelRelay from "./BotChannelRelay.ts";
import * as TelegramChannel from "./TelegramChannel.ts";
import { TELEGRAM_MESSAGE_LIMIT, type TelegramUpdate } from "./TelegramBotApi.ts";

const TOKEN = "123456:SECRET-token_value";
const OWNER = 42;
const STRANGER = 7;
const PROJECT = ProjectId.make("project:scratch");
const MAIN_THREAD = ThreadId.make("thread:bot-main");

type Batch = ReadonlyArray<TelegramUpdate> | "unauthorized";

interface Fake {
  /** Each getUpdates call takes one batch, so the poller waits until a test offers one. */
  readonly batches: Queue.Queue<Batch>;
  readonly sent: Queue.Queue<{ readonly chatId: number; readonly text: string }>;
  readonly calls: Array<{ readonly method: string; readonly body: Record<string, unknown> }>;
  readonly sends: Queue.Queue<ThreadManagementService.ThreadManagementSendInput>;
  /** Completes run `run-<n>` (n counts sends from 1) with that assistant reply. */
  readonly finish: (run: number, reply: string) => Effect.Effect<void>;
  readonly logs: Queue.Queue<string>;
  readonly logLines: Array<string>;
}

const textUpdate = (
  updateId: number,
  messageId: number,
  from: number,
  text: string | undefined,
  chatType = "private",
): TelegramUpdate => ({
  update_id: updateId,
  message: {
    message_id: messageId,
    chat: { id: from, type: chatType },
    from: { id: from },
    ...(text === undefined ? {} : { text }),
  },
});

const makeFake = Effect.gen(function* () {
  const fake: Fake = {
    batches: yield* Queue.unbounded<Batch>(),
    sent: yield* Queue.unbounded<{ readonly chatId: number; readonly text: string }>(),
    calls: [],
    sends: yield* Queue.unbounded<ThreadManagementService.ThreadManagementSendInput>(),
    finish: (run, reply) =>
      Effect.flatMap(runReplies(run), (deferred) => Deferred.succeed(deferred, reply)),
    logs: yield* Queue.unbounded<string>(),
    logLines: [],
  };
  const replies = new Map<string, Deferred.Deferred<string>>();
  const runReplies = (run: number) =>
    Effect.gen(function* () {
      const id = `run-${run}`;
      const existing = replies.get(id);
      if (existing !== undefined) return existing;
      const created = yield* Deferred.make<string>();
      replies.set(id, created);
      return created;
    });
  const receipts = new Set<string>();

  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const [, token, method] = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname) ?? [];
      assert.equal(token, TOKEN);
      const body =
        request.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(request.body.body)) as Record<string, unknown>)
          : {};
      fake.calls.push({ method: method ?? "", body });
      const ok = (result: unknown) =>
        HttpClientResponse.fromWeb(request, Response.json({ ok: true, result }));
      if (method === "getUpdates") {
        const batch = yield* Queue.take(fake.batches);
        return batch === "unauthorized"
          ? HttpClientResponse.fromWeb(
              request,
              Response.json(
                { ok: false, error_code: 401, description: "Unauthorized" },
                { status: 401 },
              ),
            )
          : ok(batch);
      }
      if (method === "sendMessage") {
        yield* Queue.offer(fake.sent, {
          chatId: body.chat_id as number,
          text: body.text as string,
        });
      }
      return ok(true);
    }),
  );

  let runs = 0;
  const threads = {
    hasReceipt: (commandId: string) => Effect.sync(() => receipts.has(commandId)),
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed({ id: threadId, projectId: PROJECT } as never),
    sendToThread: (input: ThreadManagementService.ThreadManagementSendInput) =>
      Effect.gen(function* () {
        receipts.add(input.commandId);
        runs += 1;
        yield* Queue.offer(fake.sends, input);
        return { run: { id: RunId.make(`run-${runs}`) } } as never;
      }),
    waitForThread: (input: { readonly runId?: RunId }) =>
      Effect.gen(function* () {
        const run = Number(input.runId!.slice("run-".length));
        yield* Deferred.await(yield* runReplies(run));
        return {
          threadId: MAIN_THREAD,
          run: { id: input.runId, status: "completed", activeAttemptId: null },
          timedOut: false,
        } as never;
      }),
    getProjectThreadRecords: (
      _input: unknown,
      _fields: unknown,
      filter: { readonly messageRunIds: ReadonlyArray<RunId> },
    ) =>
      Effect.gen(function* () {
        const runId = filter.messageRunIds[0]!;
        const text = yield* Deferred.await(yield* runReplies(Number(runId.slice("run-".length))));
        return {
          messages: [{ id: MessageId.make(`reply:${runId}`), runId, role: "assistant", text }],
          turnItems: [],
          providerTurns: [],
        } as never;
      }),
  };

  const logger = Logger.make((entry) => {
    const line = Logger.formatLogFmt.log(entry);
    fake.logLines.push(line);
    Queue.offerUnsafe(fake.logs, line);
  });
  return { fake, client, threads, logger };
});

const withChannel = <A, E>(
  body: (
    fake: Fake,
  ) => Effect.Effect<
    A,
    E,
    | TelegramChannel.TelegramChannel
    | BotStore.BotStore
    | ServerSecretStore.ServerSecretStore
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-telegram-channel-" });
    const { fake, client, threads, logger } = yield* makeFake;
    const dependencies = Layer.mergeAll(
      BotStore.layer,
      ServerSecretStore.layer,
      Layer.succeed(HttpClient.HttpClient, client),
      Layer.mock(ThreadManagementService.ThreadManagementService)(threads as never),
    ).pipe(Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)));
    return yield* body(fake).pipe(
      Effect.provide(
        TelegramChannel.layer.pipe(
          Layer.provide(BotChannelRelay.layer),
          Layer.provideMerge(dependencies),
          // Under the channel, so its pollers log here too.
          Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

/** A bot with Telegram on for OWNER, a main thread and a token, so its poller is running. */
const setUpBot = Effect.gen(function* () {
  const store = yield* BotStore.BotStore;
  const created = yield* store.create({
    displayName: "Scout",
    channels: { telegram: { enabled: true, ownerUserIds: [OWNER] } },
  });
  const bot = yield* store.update({ id: created.id, mainThreadId: MAIN_THREAD });
  yield* (yield* TelegramChannel.TelegramChannel).setToken({ id: bot.id, token: TOKEN });
  return bot;
});

const untilLog = (fake: Fake, pattern: RegExp) =>
  Effect.gen(function* () {
    while (true) {
      const line = yield* Queue.take(fake.logs);
      if (pattern.test(line)) return line;
    }
  });

describe("TelegramChannel", () => {
  it.effect("sends an owner's message to the main thread as the owner and relays the reply", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        const bot = yield* setUpBot;
        yield* Queue.offer(fake.batches, [textUpdate(1, 10, OWNER, "What's on today?")]);
        const sent = yield* Queue.take(fake.sends);
        assert.equal(sent.threadId, MAIN_THREAD);
        assert.equal(sent.projectId, PROJECT);
        assert.equal(sent.text, "What's on today?");
        assert.equal(sent.createdBy, "user");
        assert.equal(sent.mode, "queue");
        assert.equal(sent.commandId, `channel:telegram:${bot.id}:${OWNER}:10`);

        yield* fake.finish(1, "Two reviews and a deploy.");
        assert.deepStrictEqual(yield* Queue.take(fake.sent), {
          chatId: OWNER,
          text: "Two reviews and a deploy.",
        });
        assert.isTrue(
          fake.calls.some(
            (call) =>
              call.method === "sendChatAction" &&
              call.body.chat_id === OWNER &&
              call.body.action === "typing",
          ),
        );
      }),
    ),
  );

  it.effect("drops and logs a sender outside the allowlist, and ignores group chats", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* Queue.offer(fake.batches, [
          textUpdate(1, 10, STRANGER, "let me in"),
          textUpdate(2, 11, OWNER, "from a group", "group"),
          textUpdate(3, 12, OWNER, "hello"),
        ]);
        const sent = yield* Queue.take(fake.sends);
        assert.equal(sent.text, "hello");
        assert.equal(yield* Queue.size(fake.sends), 0);
        // Updates are handled in order, so the stranger's drop is already logged.
        const dropped = fake.logLines.find((line) => /not an owner/.test(line));
        // logfmt quotes the annotations as JSON.
        assert.include(dropped, String.raw`\"senderId\":\"${STRANGER}\"`);
      }),
    ),
  );

  it.effect("sends a redelivered message to the thread once and acknowledges each batch", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* Queue.offer(fake.batches, [textUpdate(1, 10, OWNER, "first")]);
        assert.equal((yield* Queue.take(fake.sends)).text, "first");
        yield* fake.finish(1, "one");
        assert.equal((yield* Queue.take(fake.sent)).text, "one");

        // As after a restart, before the offset reached Telegram.
        yield* Queue.offer(fake.batches, [textUpdate(1, 10, OWNER, "first")]);
        yield* Queue.offer(fake.batches, [textUpdate(2, 11, OWNER, "second")]);
        assert.equal((yield* Queue.take(fake.sends)).text, "second");
        yield* fake.finish(2, "two");
        assert.equal((yield* Queue.take(fake.sent)).text, "two");

        const offsets = fake.calls
          .filter((call) => call.method === "getUpdates")
          .map((call) => call.body.offset);
        assert.deepStrictEqual(offsets.slice(0, 3), [undefined, 2, 2]);
      }),
    ),
  );

  it.effect("splits a reply longer than Telegram's limit", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        const paragraphs = Array.from({ length: 3 }, (_, index) =>
          String(index).repeat(TELEGRAM_MESSAGE_LIMIT - 100),
        );
        yield* Queue.offer(fake.batches, [textUpdate(1, 10, OWNER, "the long version")]);
        yield* Queue.take(fake.sends);
        yield* fake.finish(1, paragraphs.join("\n"));
        const chunks = [
          yield* Queue.take(fake.sent),
          yield* Queue.take(fake.sent),
          yield* Queue.take(fake.sent),
        ].map((message) => message.text);
        assert.deepStrictEqual(chunks, paragraphs);
      }),
    ),
  );

  it.effect("sends nothing when the reply is NO_REPLY", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* Queue.offer(fake.batches, [textUpdate(1, 10, OWNER, "fyi, no answer needed")]);
        yield* Queue.take(fake.sends);
        yield* fake.finish(1, BotChannelRelay.NO_REPLY);
        yield* Queue.offer(fake.batches, [textUpdate(2, 11, OWNER, "and this one?")]);
        yield* Queue.take(fake.sends);
        yield* fake.finish(2, "Answered.");
        assert.equal((yield* Queue.take(fake.sent)).text, "Answered.");
        assert.isFalse(fake.calls.some((call) => call.body.text === BotChannelRelay.NO_REPLY));
      }),
    ),
  );

  it.effect("queues a message that arrives during a turn and answers each in its own reply", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* Queue.offer(fake.batches, [textUpdate(1, 10, OWNER, "start the long job")]);
        yield* Queue.take(fake.sends);
        // The first turn is still running.
        yield* Queue.offer(fake.batches, [textUpdate(2, 11, OWNER, "also, quick question")]);
        const queued = yield* Queue.take(fake.sends);
        assert.equal(queued.text, "also, quick question");
        assert.equal(queued.mode, "queue");

        yield* fake.finish(2, "Quick answer.");
        assert.equal((yield* Queue.take(fake.sent)).text, "Quick answer.");
        yield* fake.finish(1, "Job done.");
        assert.equal((yield* Queue.take(fake.sent)).text, "Job done.");
      }),
    ),
  );

  it.effect("keeps the token out of bot.json, logs and RPC results, and clears it", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        const bot = yield* setUpBot;
        const channel = yield* TelegramChannel.TelegramChannel;
        const { botsDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        yield* Queue.offer(fake.batches, "unauthorized");
        yield* untilLog(fake, /polling failed/);

        const botJson = yield* fs.readFileString(path.join(botsDir, bot.id, "bot.json"));
        assert.notInclude(botJson, TOKEN);
        const status = yield* channel.tokenStatus(bot.id);
        assert.deepStrictEqual(status, { id: bot.id, tokenSet: true });
        const listed: ReadonlyArray<Bot> = yield* (yield* BotStore.BotStore).list;
        assert.notInclude(JSON.stringify([status, listed]), TOKEN);
        assert.isNotEmpty(fake.logLines);
        assert.notInclude(fake.logLines.join("\n"), TOKEN);

        assert.deepStrictEqual(yield* channel.setToken({ id: bot.id, token: null }), {
          id: bot.id,
          tokenSet: false,
        });
        yield* untilLog(fake, /Telegram channel stopped/);
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        assert.isTrue(Option.isNone(yield* secrets.get(TelegramChannel.tokenSecretName(bot.id))));
      }),
    ),
  );

  it.effect("stops polling when the channel is turned off and drops the token with the bot", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        const bot = yield* setUpBot;
        const store = yield* BotStore.BotStore;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* untilLog(fake, /Telegram channel started/);

        yield* store.update({
          id: bot.id,
          channels: { telegram: { enabled: false, ownerUserIds: [OWNER] } },
        });
        yield* untilLog(fake, /Telegram channel stopped/);
        yield* store.update({
          id: bot.id,
          channels: { telegram: { enabled: true, ownerUserIds: [OWNER] } },
        });
        yield* untilLog(fake, /Telegram channel started/);

        yield* store.delete(bot.id);
        yield* untilLog(fake, /Telegram channel stopped/);
        assert.isTrue(Option.isNone(yield* secrets.get(TelegramChannel.tokenSecretName(bot.id))));
      }),
    ),
  );

  it.effect("tells an owner that only text reaches the bot", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* Queue.offer(fake.batches, [
          textUpdate(1, 10, STRANGER, undefined),
          textUpdate(2, 11, OWNER, undefined),
        ]);
        assert.deepStrictEqual(yield* Queue.take(fake.sent), {
          chatId: OWNER,
          text: TelegramChannel.TEXT_ONLY_NOTE,
        });
        assert.equal(yield* Queue.size(fake.sends), 0);
      }),
    ),
  );
});
