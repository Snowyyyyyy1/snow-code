import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type Bot,
  type ChatAttachment,
  ChatAttachmentId,
  MessageId,
  type OrchestrationV2Command,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import { createAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as SpeechService from "../../speech/SpeechService.ts";
import * as BotStore from "../BotStore.ts";
import * as BotChannelRelay from "./BotChannelRelay.ts";
import * as TelegramChannel from "./TelegramChannel.ts";
import * as VoiceNotes from "./voiceNotes.ts";
import {
  TELEGRAM_MESSAGE_LIMIT,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramUpdate,
} from "./TelegramBotApi.ts";

const TOKEN = "123456:SECRET-token_value";
const OWNER = 42;
const STRANGER = 7;
const PROJECT = ProjectId.make("project:scratch");
const MAIN_THREAD = ThreadId.make("thread:bot-main");
const CHILD_THREAD = ThreadId.make("thread:bot-child");
const OTHER_THREAD = ThreadId.make("thread:someone-else");
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

type Batch = ReadonlyArray<TelegramUpdate> | "unauthorized";

interface Call {
  readonly method: string;
  readonly body: Record<string, unknown>;
  /** The multipart file of sendPhoto or sendDocument. */
  readonly file?: { readonly field: string; readonly name: string; readonly bytes: Uint8Array };
}

interface FakeRequest {
  readonly threadId: ThreadId;
  readonly request: {
    readonly id: RuntimeRequestId;
    readonly kind: string;
    status: string;
    readonly responseCapability: { readonly type: string };
  };
  readonly item: Record<string, unknown>;
}

interface Fake {
  /** Each getUpdates call takes one batch, so the poller waits until a test offers one. */
  readonly batches: Queue.Queue<Batch>;
  readonly sent: Queue.Queue<{ readonly chatId: number; readonly text: string }>;
  /** Every Bot API call other than getUpdates, as it arrives. */
  readonly api: Queue.Queue<Call>;
  readonly calls: Array<Call>;
  readonly sends: Queue.Queue<ThreadManagementService.ThreadManagementSendInput>;
  /** Completes run `run-<n>` (n counts sends from 1) with that assistant reply. */
  readonly finish: (
    run: number,
    reply: string,
    attachments?: ReadonlyArray<ChatAttachment>,
  ) => Effect.Effect<void>;
  /** Raises a pending request and announces it as the orchestrator does. */
  readonly raise: (request: FakeRequest) => Effect.Effect<void>;
  readonly requests: Map<RuntimeRequestId, FakeRequest>;
  readonly dispatched: Array<OrchestrationV2Command>;
  /** Files the fake serves at `/file/bot<token>/<path>`; a missing path answers 500. */
  readonly files: Map<string, Uint8Array>;
  readonly logs: Queue.Queue<string>;
  readonly logLines: Array<string>;
  /** How this server transcribes; a test changes it before a voice note arrives. */
  readonly speech: {
    localModel: boolean;
    cloudKey: "openai" | "xai" | null;
    /** Attempts the local model refuses as busy before it answers. */
    busyAttempts: number;
    transcript: string;
  };
  /** Every transcription attempt: where it went and the PCM it got. */
  readonly transcriptions: Queue.Queue<{ readonly route: string; readonly pcm: Uint8Array }>;
}

const message = (
  messageId: number,
  from: number,
  fields: Partial<TelegramMessage> = {},
  chatType = "private",
): TelegramMessage => ({
  message_id: messageId,
  chat: { id: from, type: chatType },
  from: { id: from },
  ...fields,
});

const textUpdate = (
  updateId: number,
  messageId: number,
  from: number,
  text: string | undefined,
  chatType = "private",
): TelegramUpdate => ({
  update_id: updateId,
  message: message(messageId, from, text === undefined ? {} : { text }, chatType),
});

const pressUpdate = (
  updateId: number,
  from: number,
  data: string,
  prompt: { readonly messageId: number; readonly text: string },
): TelegramUpdate => ({
  update_id: updateId,
  callback_query: {
    id: `press-${updateId}`,
    from: { id: from },
    data,
    message: { message_id: prompt.messageId, chat: { id: OWNER }, text: prompt.text },
  } satisfies TelegramCallbackQuery,
});

const approval = (id: string, threadId = MAIN_THREAD): FakeRequest => ({
  threadId,
  request: {
    id: RuntimeRequestId.make(id),
    kind: "command",
    status: "pending",
    responseCapability: { type: "live" },
  },
  item: {
    type: "approval_request",
    requestId: id,
    requestKind: "command",
    prompt: "rm -rf build",
  },
});

const makeFake = Effect.gen(function* () {
  const events = yield* Queue.unbounded<unknown>();
  const fake: Fake = {
    batches: yield* Queue.unbounded<Batch>(),
    sent: yield* Queue.unbounded<{ readonly chatId: number; readonly text: string }>(),
    api: yield* Queue.unbounded<Call>(),
    calls: [],
    sends: yield* Queue.unbounded<ThreadManagementService.ThreadManagementSendInput>(),
    finish: (run, reply, attachments = []) =>
      Effect.flatMap(runReplies(run), (deferred) =>
        Deferred.succeed(deferred, { text: reply, attachments }),
      ),
    raise: (request) =>
      Effect.gen(function* () {
        fake.requests.set(request.request.id, request);
        yield* Queue.offer(events, {
          type: "runtime-request.updated",
          threadId: request.threadId,
          payload: request.request,
        });
      }),
    requests: new Map(),
    dispatched: [],
    files: new Map(),
    logs: yield* Queue.unbounded<string>(),
    logLines: [],
    speech: { localModel: true, cloudKey: null, busyAttempts: 0, transcript: "call Sam at five" },
    transcriptions: yield* Queue.unbounded<{
      readonly route: string;
      readonly pcm: Uint8Array;
    }>(),
  };
  const replies = new Map<
    string,
    Deferred.Deferred<{ text: string; attachments: ReadonlyArray<ChatAttachment> }>
  >();
  const runReplies = (run: number) =>
    Effect.gen(function* () {
      const id = `run-${run}`;
      const existing = replies.get(id);
      if (existing !== undefined) return existing;
      const created = yield* Deferred.make<{
        text: string;
        attachments: ReadonlyArray<ChatAttachment>;
      }>();
      replies.set(id, created);
      return created;
    });
  const receipts = new Set<string>();

  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const download = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname);
      if (download !== null) {
        assert.equal(download[1], TOKEN);
        const bytes = fake.files.get(download[2]!);
        return HttpClientResponse.fromWeb(
          request,
          bytes === undefined ? new Response("gone", { status: 500 }) : new Response(bytes),
        );
      }
      const [, token, method] = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname) ?? [];
      assert.equal(token, TOKEN);
      let body: Record<string, unknown> = {};
      let file: Call["file"];
      if (request.body._tag === "Uint8Array") {
        body = JSON.parse(new TextDecoder().decode(request.body.body)) as Record<string, unknown>;
      } else if (request.body._tag === "FormData") {
        for (const [field, value] of request.body.formData.entries()) {
          if (typeof value === "string") body[field] = value;
          else {
            file = {
              field,
              name: value.name,
              bytes: new Uint8Array(yield* Effect.promise(() => value.arrayBuffer())),
            };
          }
        }
      }
      const call: Call = { method: method ?? "", body, ...(file === undefined ? {} : { file }) };
      const ok = (result: unknown) =>
        HttpClientResponse.fromWeb(request, Response.json({ ok: true, result }));
      if (method === "getUpdates") {
        fake.calls.push(call);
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
      fake.calls.push(call);
      yield* Queue.offer(fake.api, call);
      if (method === "sendMessage" && body.reply_markup === undefined) {
        yield* Queue.offer(fake.sent, {
          chatId: body.chat_id as number,
          text: body.text as string,
        });
      }
      if (method === "getFile") {
        const fileId = body.file_id as string;
        return ok({ file_id: fileId, file_path: `documents/${fileId}` });
      }
      return ok(true);
    }),
  );

  let runs = 0;
  const threads = {
    hasReceipt: (commandId: string) => Effect.sync(() => receipts.has(commandId)),
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed({
        id: threadId,
        projectId: PROJECT,
        lineage:
          threadId === CHILD_THREAD
            ? {
                parentThreadId: MAIN_THREAD,
                relationshipToParent: "subagent",
                rootThreadId: MAIN_THREAD,
              }
            : { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      } as never),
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
        const { text, attachments } = yield* Deferred.await(
          yield* runReplies(Number(runId.slice("run-".length))),
        );
        return {
          messages: [
            { id: MessageId.make(`reply:${runId}`), runId, role: "assistant", text, attachments },
          ],
          turnItems: [],
          providerTurns: [],
        } as never;
      }),
    getThreadRecords: (
      threadId: ThreadId,
      _fields: unknown,
      filter: { readonly runtimeRequestStatuses?: ReadonlyArray<string> } = {},
    ) =>
      Effect.sync(() => {
        const held = [...fake.requests.values()].filter(
          (entry) =>
            entry.threadId === threadId &&
            (filter.runtimeRequestStatuses?.includes(entry.request.status) ?? true),
        );
        return {
          runtimeRequests: held.map((entry) => ({ ...entry.request })),
          turnItems: held.map((entry) => entry.item),
        } as never;
      }),
    dispatch: (command: OrchestrationV2Command) =>
      Effect.gen(function* () {
        if (command.type !== "runtime-request.respond") return yield* Effect.die("unexpected");
        const held = fake.requests.get(command.requestId);
        if (held?.request.status !== "pending") {
          return yield* Effect.fail({ _tag: "OrchestratorDispatchError" });
        }
        held.request.status = "resolved";
        fake.dispatched.push(command);
        return { sequence: fake.dispatched.length } as never;
      }),
    streamDomainEvents: Stream.fromQueue(events),
  };

  const logger = Logger.make((entry) => {
    const line = Logger.formatLogFmt.log(entry);
    fake.logLines.push(line);
    Queue.offerUnsafe(fake.logs, line);
  });
  const speech = {
    status: Effect.sync(() => ({
      supported: true,
      state: fake.speech.localModel ? "ready" : "missing-model",
    })),
    transcribe: (pcm: Uint8Array) =>
      Effect.gen(function* () {
        yield* Queue.offer(fake.transcriptions, { route: "local", pcm });
        if (fake.speech.busyAttempts > 0) {
          fake.speech.busyAttempts -= 1;
          return yield* new SpeechService.SpeechBusyError({ operation: "transcription" });
        }
        return fake.speech.transcript;
      }),
  };
  const cloudSpeech = {
    configured: Effect.sync(() => ({
      openai: fake.speech.cloudKey === "openai",
      xai: fake.speech.cloudKey === "xai",
      openrouter: false,
    })),
    transcribe: (provider: string, pcm: Uint8Array) =>
      Queue.offer(fake.transcriptions, { route: provider, pcm }).pipe(
        Effect.as(fake.speech.transcript),
      ),
  };
  return { fake, client, threads, logger, speech, cloudSpeech };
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
    const { fake, client, threads, logger, speech, cloudSpeech } = yield* makeFake;
    const dependencies = Layer.mergeAll(
      BotStore.layer,
      ServerSecretStore.layer,
      Layer.succeed(HttpClient.HttpClient, client),
      Layer.mock(ThreadManagementService.ThreadManagementService)(threads as never),
      Layer.mock(DocumentText.DocumentText)({ ensure: () => Effect.undefined }),
      Layer.mock(SpeechService.SpeechService)(speech as never),
      Layer.mock(CloudSpeech.CloudSpeech)(cloudSpeech as never),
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

const untilCall = (fake: Fake, method: string) =>
  Effect.gen(function* () {
    while (true) {
      const call = yield* Queue.take(fake.api);
      if (call.method === method) return call;
    }
  });

/** The button labels and payloads of a prompt the bot posted. */
const buttonsOf = (call: Call) =>
  (
    call.body.reply_markup as {
      readonly inline_keyboard: ReadonlyArray<
        ReadonlyArray<{ readonly text: string; readonly callback_data: string }>
      >;
    }
  ).inline_keyboard.map(([button]) => ({ text: button!.text, data: button!.callback_data }));

const VOICE_PATH = "documents/voice-1";

/** Serves the one-second fixture as the voice note `voice-1`. */
const serveVoiceNote = (fake: Fake) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const bytes = yield* (yield* FileSystem.FileSystem).readFile(
      path.join(import.meta.dirname, "../../speech/fixtures/sine-440hz-1s.ogg"),
    );
    fake.files.set(VOICE_PATH, bytes);
  });

const voiceUpdate = (
  updateId: number,
  from: number,
  fields: Partial<TelegramMessage> = { voice: { file_id: "voice-1", duration: 1 } },
): TelegramUpdate => ({ update_id: updateId, message: message(10 + updateId, from, fields) });

const downloaded = (fake: Fake) => fake.calls.some((call) => call.method === "getFile");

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

  it.effect("tells an owner which messages reach the bot", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* Queue.offer(fake.batches, [
          textUpdate(1, 10, STRANGER, undefined),
          textUpdate(2, 11, OWNER, undefined),
        ]);
        assert.deepStrictEqual(yield* Queue.take(fake.sent), {
          chatId: OWNER,
          text: TelegramChannel.UNSUPPORTED_MESSAGE_NOTE,
        });
        assert.equal(yield* Queue.size(fake.sends), 0);
      }),
    ),
  );

  it.effect("posts a pending approval to the owner with Approve and Decline buttons", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* fake.raise(approval("request-1"));
        const prompt = yield* untilCall(fake, "sendMessage");
        assert.equal(prompt.body.chat_id, OWNER);
        assert.include(prompt.body.text as string, "rm -rf build");
        assert.deepStrictEqual(
          buttonsOf(prompt).map((button) => button.text),
          ["Approve", "Decline"],
        );
        assert.isTrue(buttonsOf(prompt).every((button) => button.data.length <= 64));
      }),
    ),
  );

  it.effect("answers a request when the owner presses a button and shows the outcome", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        const bot = yield* setUpBot;
        yield* fake.raise(approval("request-1"));
        const prompt = yield* untilCall(fake, "sendMessage");
        const [approve] = buttonsOf(prompt);
        const original = prompt.body.text as string;
        yield* Queue.offer(fake.batches, [
          pressUpdate(1, OWNER, approve!.data, { messageId: 99, text: original }),
        ]);

        const answered = yield* untilCall(fake, "answerCallbackQuery");
        assert.equal(answered.body.callback_query_id, "press-1");
        assert.equal(answered.body.text, "Answered: Approve");
        const edited = yield* untilCall(fake, "editMessageText");
        assert.equal(edited.body.message_id, 99);
        assert.equal(edited.body.text, `${original}\n\nAnswered: Approve`);
        assert.deepStrictEqual(fake.dispatched, [
          {
            type: "runtime-request.respond",
            commandId: `channel:telegram:${bot.id}:request:request-1:0`,
            threadId: MAIN_THREAD,
            requestId: "request-1",
            decision: "accept",
          },
        ] as never);
      }),
    ),
  );

  it.effect("refuses a press from someone who is not an owner", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* fake.raise(approval("request-1"));
        const [approve] = buttonsOf(yield* untilCall(fake, "sendMessage"));
        yield* Queue.offer(fake.batches, [
          pressUpdate(1, STRANGER, approve!.data, { messageId: 99, text: "prompt" }),
        ]);
        const answered = yield* untilCall(fake, "answerCallbackQuery");
        assert.equal(answered.body.text, BotChannelRelay.NOT_OWNER_NOTICE);
        assert.deepStrictEqual(fake.dispatched, []);
        assert.equal(
          fake.requests.get(RuntimeRequestId.make("request-1"))!.request.status,
          "pending",
        );
        assert.isFalse(fake.calls.some((call) => call.method === "editMessageText"));
      }),
    ),
  );

  it.effect("changes nothing when a request was already answered here or in the app", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* fake.raise(approval("request-1"));
        const [approve, decline] = buttonsOf(yield* untilCall(fake, "sendMessage"));
        yield* fake.raise(approval("request-2"));
        const [approveSecond] = buttonsOf(yield* untilCall(fake, "sendMessage"));
        // As if the owner answered the second request in the app.
        fake.requests.get(RuntimeRequestId.make("request-2"))!.request.status = "resolved";

        yield* Queue.offer(fake.batches, [
          pressUpdate(1, OWNER, approve!.data, { messageId: 98, text: "first" }),
          pressUpdate(2, OWNER, decline!.data, { messageId: 98, text: "first" }),
          pressUpdate(3, OWNER, approveSecond!.data, { messageId: 99, text: "second" }),
        ]);
        const notices = [
          yield* untilCall(fake, "answerCallbackQuery"),
          yield* untilCall(fake, "answerCallbackQuery"),
          yield* untilCall(fake, "answerCallbackQuery"),
        ].map((call) => call.body.text);
        assert.deepStrictEqual(notices, [
          "Answered: Approve",
          BotChannelRelay.ALREADY_ANSWERED_NOTICE,
          BotChannelRelay.ALREADY_ANSWERED_NOTICE,
        ]);
        assert.deepStrictEqual(
          fake.dispatched.map((command) =>
            command.type === "runtime-request.respond"
              ? `${command.requestId}:${command.decision}`
              : null,
          ),
          ["request-1:accept"],
        );
      }),
    ),
  );

  it.effect("offers a question's options and answers with the chosen option's value", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* fake.raise({
          threadId: MAIN_THREAD,
          request: {
            id: RuntimeRequestId.make("question-1"),
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "live" },
          },
          item: {
            type: "user_input_request",
            requestId: "question-1",
            questions: [
              {
                id: "target",
                header: "Deploy",
                question: "Where should it go?",
                options: [
                  { label: "Staging", description: "Safe", value: "staging" },
                  { label: "Production", description: "Live" },
                ],
              },
            ],
          },
        });
        const prompt = yield* untilCall(fake, "sendMessage");
        assert.include(prompt.body.text as string, "Where should it go?");
        const [, production] = buttonsOf(prompt);
        assert.equal(production!.text, "Production");
        yield* Queue.offer(fake.batches, [
          pressUpdate(1, OWNER, production!.data, { messageId: 99, text: "prompt" }),
        ]);
        yield* untilCall(fake, "answerCallbackQuery");
        const [answer] = fake.dispatched;
        assert.deepStrictEqual(
          answer?.type === "runtime-request.respond" ? answer.answers : undefined,
          { target: "Production" },
        );
      }),
    ),
  );

  it.effect("answers a main-thread question from a button posted before a restart", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        const before = approval("request-old");
        fake.requests.set(before.request.id, before);
        const hash = yield* Effect.promise(() =>
          crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${MAIN_THREAD}\nrequest-old`)),
        );
        const key = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0"))
          .join("")
          .slice(0, 24);
        yield* Queue.offer(fake.batches, [
          pressUpdate(1, OWNER, `rq:${key}:1`, { messageId: 99, text: "prompt" }),
        ]);
        assert.equal(
          (yield* untilCall(fake, "answerCallbackQuery")).body.text,
          "Answered: Decline",
        );
        assert.equal(fake.requests.get(before.request.id)!.request.status, "resolved");
      }),
    ),
  );

  it.effect("posts a delegated task's approval but not threads the bot does not follow", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* fake.raise(approval("elsewhere", OTHER_THREAD));
        yield* fake.raise(approval("child", CHILD_THREAD));
        const prompt = yield* untilCall(fake, "sendMessage");
        assert.include(prompt.body.text as string, "rm -rf build");
        yield* fake.raise(approval("main"));
        yield* untilCall(fake, "sendMessage");
        assert.equal(fake.calls.filter((call) => call.method === "sendMessage").length, 2);
      }),
    ),
  );

  it.effect("stores an owner's photo as an attachment of the queued message", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        fake.files.set("documents/photo-big", JPEG);
        yield* Queue.offer(fake.batches, [
          {
            update_id: 1,
            message: message(10, OWNER, {
              caption: "What is this?",
              photo: [
                { file_id: "photo-small", file_size: 3 },
                { file_id: "photo-big", file_size: JPEG.byteLength },
              ],
            }),
          },
        ]);
        const sent = yield* Queue.take(fake.sends);
        assert.equal(sent.text, "What is this?");
        assert.equal(sent.attachments.length, 1);
        const [attachment] = sent.attachments;
        assert.equal(attachment!.type, "image");
        assert.equal(attachment!.mimeType, "image/jpeg");
        assert.equal(attachment!.sizeBytes, JPEG.byteLength);
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const stored = yield* (yield* FileSystem.FileSystem).readFile(
          resolveAttachmentPath({ attachmentsDir, attachment: attachment! })!,
        );
        assert.deepStrictEqual(stored, JPEG);
        assert.isTrue(
          fake.calls.some((call) => call.method === "getFile" && call.body.file_id === "photo-big"),
        );
      }),
    ),
  );

  it.effect("refuses a file over the limit without downloading it", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        const limit = TelegramChannel.inboundFileLimit("file");
        yield* Queue.offer(fake.batches, [
          {
            update_id: 1,
            message: message(10, OWNER, {
              document: { file_id: "huge", file_name: "dump.zip", file_size: limit + 1 },
            }),
          },
        ]);
        assert.deepStrictEqual(yield* Queue.take(fake.sent), {
          chatId: OWNER,
          text: TelegramChannel.fileTooLargeNote(limit),
        });
        assert.equal(yield* Queue.size(fake.sends), 0);
        assert.isFalse(fake.calls.some((call) => call.method === "getFile"));
      }),
    ),
  );

  it.effect("sends the attachments of the reply after its text", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const attachment: ChatAttachment = {
          type: "image",
          id: ChatAttachmentId.make(createAttachmentId(MAIN_THREAD)!),
          name: "chart.jpg",
          mimeType: "image/jpeg",
          sizeBytes: JPEG.byteLength,
        };
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });
        yield* fs.writeFile(resolveAttachmentPath({ attachmentsDir, attachment })!, JPEG);

        yield* Queue.offer(fake.batches, [textUpdate(1, 10, OWNER, "chart please")]);
        yield* Queue.take(fake.sends);
        yield* fake.finish(1, "Here it is.", [attachment]);
        assert.equal((yield* Queue.take(fake.sent)).text, "Here it is.");
        const photo = yield* untilCall(fake, "sendPhoto");
        assert.equal(photo.body.chat_id, String(OWNER));
        assert.deepStrictEqual(photo.file, { field: "photo", name: "chart.jpg", bytes: JPEG });
      }),
    ),
  );

  it.effect("keeps the token out of the logs when a file download fails", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* Queue.offer(fake.batches, [
          {
            update_id: 1,
            message: message(10, OWNER, {
              document: { file_id: "missing", file_name: "notes.txt", mime_type: "text/plain" },
            }),
          },
        ]);
        assert.deepStrictEqual(yield* Queue.take(fake.sent), {
          chatId: OWNER,
          text: TelegramChannel.DOWNLOAD_FAILED_NOTE,
        });
        const logged = yield* untilLog(fake, /could not download a Telegram file/);
        assert.include(logged, "downloadFile");
        assert.notInclude(fake.logLines.join("\n"), TOKEN);
        assert.equal(yield* Queue.size(fake.sends), 0);
      }),
    ),
  );

  it.effect("queues an owner's voice note as its transcript, marked as spoken", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* serveVoiceNote(fake);
        yield* Queue.offer(fake.batches, [voiceUpdate(1, OWNER)]);
        const sent = yield* Queue.take(fake.sends);
        assert.equal(sent.text, `${VoiceNotes.VOICE_NOTE_PREFIX} call Sam at five`);
        assert.equal(sent.createdBy, "user");
        assert.equal(sent.attachments.length, 0);
        const { route, pcm } = yield* Queue.take(fake.transcriptions);
        assert.equal(route, "local");
        // About a second of 16 kHz Float32 samples.
        assert.approximately(pcm.byteLength / Float32Array.BYTES_PER_ELEMENT, 16_000, 960);
      }),
    ),
  );

  it.effect("transcribes with a saved cloud key when no local model is installed", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* serveVoiceNote(fake);
        fake.speech.localModel = false;
        fake.speech.cloudKey = "xai";
        yield* Queue.offer(fake.batches, [
          voiceUpdate(1, OWNER, {
            audio: { file_id: "voice-1", duration: 1, mime_type: "audio/ogg" },
            caption: "from the car",
          }),
        ]);
        const sent = yield* Queue.take(fake.sends);
        assert.equal(sent.text, `from the car\n\n${VoiceNotes.VOICE_NOTE_PREFIX} call Sam at five`);
        assert.equal((yield* Queue.take(fake.transcriptions)).route, "xai");
      }),
    ),
  );

  it.effect("refuses a voice note over five minutes without downloading it", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* Queue.offer(fake.batches, [
          voiceUpdate(1, OWNER, {
            voice: { file_id: "voice-1", duration: VoiceNotes.MAX_VOICE_NOTE_SECONDS + 1 },
          }),
        ]);
        assert.equal((yield* Queue.take(fake.sent)).text, VoiceNotes.VOICE_TOO_LONG_NOTE);
        assert.isFalse(downloaded(fake));
        assert.equal(yield* Queue.size(fake.sends), 0);
      }),
    ),
  );

  it.effect("never downloads or transcribes a stranger's voice note", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* serveVoiceNote(fake);
        yield* Queue.offer(fake.batches, [
          voiceUpdate(1, STRANGER),
          textUpdate(2, 20, OWNER, "hello"),
        ]);
        assert.equal((yield* Queue.take(fake.sends)).text, "hello");
        assert.isFalse(downloaded(fake));
        assert.equal(yield* Queue.size(fake.transcriptions), 0);
        assert.isTrue(fake.logLines.some((line) => /not an owner/.test(line)));
      }),
    ),
  );

  it.effect("retries while the local model is busy, then tells the owner", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* serveVoiceNote(fake);
        fake.speech.busyAttempts = Number.POSITIVE_INFINITY;
        yield* Queue.offer(fake.batches, [voiceUpdate(1, OWNER)]);
        yield* Queue.take(fake.transcriptions);
        yield* TestClock.adjust("1 minute");
        assert.equal((yield* Queue.take(fake.sent)).text, VoiceNotes.VOICE_BUSY_NOTE);
        // The first attempt and four retries.
        assert.equal(yield* Queue.size(fake.transcriptions), 4);
        assert.equal(yield* Queue.size(fake.sends), 0);
      }),
    ),
  );

  it.effect("points the owner to Settings → Voice when nothing can transcribe", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        fake.speech.localModel = false;
        yield* Queue.offer(fake.batches, [voiceUpdate(1, OWNER)]);
        assert.equal((yield* Queue.take(fake.sent)).text, VoiceNotes.VOICE_SETUP_NOTE);
        assert.isFalse(downloaded(fake));
        assert.equal(yield* Queue.size(fake.sends), 0);
      }),
    ),
  );

  it.effect("tells the owner when a voice note had no words", () =>
    withChannel((fake) =>
      Effect.gen(function* () {
        yield* setUpBot;
        yield* serveVoiceNote(fake);
        fake.speech.transcript = "  ";
        yield* Queue.offer(fake.batches, [voiceUpdate(1, OWNER)]);
        assert.equal((yield* Queue.take(fake.sent)).text, VoiceNotes.VOICE_EMPTY_NOTE);
        assert.equal(yield* Queue.size(fake.sends), 0);
      }),
    ),
  );
});
