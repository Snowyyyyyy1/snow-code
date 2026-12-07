import {
  type Bot,
  BotError,
  type BotId,
  type BotTelegramTokenSetInput,
  type BotTelegramTokenStatus,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BotStore from "../BotStore.ts";
import * as BotChannelRelay from "./BotChannelRelay.ts";
import * as TelegramBotApi from "./TelegramBotApi.ts";
import * as VoiceNotes from "./voiceNotes.ts";

// Telegram shows "typing" for five seconds per call.
const TYPING_REFRESH = Duration.seconds(4);
const RETRY_DELAY = Duration.seconds(5);
const MAX_RETRY_DELAY = Duration.minutes(5);
export const UNSUPPORTED_MESSAGE_NOTE = "Only text, photos and files reach this bot for now.";
export const DOWNLOAD_FAILED_NOTE = "The file could not be downloaded. Try sending it again.";
const CALLBACK_PREFIX = "rq:";
const CALLBACK_DATA = new RegExp(`^${CALLBACK_PREFIX}([0-9a-f]+):(\\d+)$`);

export const fileTooLargeNote = (limitBytes: number) =>
  `That file is too large. This bot accepts up to ${Math.floor(limitBytes / (1024 * 1024))} MiB.`;

/** The most Snow Code takes in one attachment, within what Telegram lets a bot download. */
export const inboundFileLimit = (kind: BotChannelRelay.ChannelFile["kind"]) =>
  kind === "image"
    ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
    : Math.min(PROVIDER_SEND_TURN_MAX_FILE_BYTES, TelegramBotApi.TELEGRAM_DOWNLOAD_LIMIT_BYTES);

const parseCallbackData = (data: string | undefined) => {
  const match = CALLBACK_DATA.exec(data ?? "");
  return match === null ? null : { key: match[1]!, choice: Number(match[2]) };
};

/** The file a message carries: the largest size of a photo, or a document. */
const attachedFile = (message: TelegramBotApi.TelegramMessage) => {
  const photo = message.photo?.at(-1);
  if (photo !== undefined) {
    return {
      ref: photo,
      kind: "image" as const,
      name: `photo-${message.message_id}.jpg`,
      mimeType: "image/jpeg",
    };
  }
  const document = message.document;
  if (document === undefined) return null;
  const mimeType = document.mime_type ?? "application/octet-stream";
  return {
    ref: document,
    kind: isProviderSendTurnSupportedImageMimeType(mimeType)
      ? ("image" as const)
      : ("file" as const),
    name: document.file_name ?? `file-${message.message_id}`,
    mimeType,
  };
};

/** A recorded voice note, or an Ogg Opus file sent as audio; both decode the same way. */
const voiceNote = (message: TelegramBotApi.TelegramMessage) =>
  message.voice ??
  (message.audio !== undefined && /^audio\/(ogg|opus)$/.test(message.audio.mime_type ?? "")
    ? message.audio
    : null);

export const tokenSecretName = (botId: BotId) => `bot-telegram-token-${botId}`;

export class TelegramChannel extends Context.Service<
  TelegramChannel,
  {
    readonly tokenStatus: (id: BotId) => Effect.Effect<BotTelegramTokenStatus, BotError>;
    /** Saves or clears the bot's token, then starts, restarts or stops its poller. */
    readonly setToken: (
      input: BotTelegramTokenSetInput,
    ) => Effect.Effect<BotTelegramTokenStatus, BotError>;
  }
>()("t3/bots/channels/TelegramChannel") {}

interface PollerConfig {
  readonly token: string;
  readonly owners: ReadonlySet<string>;
}

export const layer = Layer.effect(
  TelegramChannel,
  Effect.gen(function* () {
    const botStore = yield* BotStore.BotStore;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const client = yield* HttpClient.HttpClient;
    const relay = yield* BotChannelRelay.BotChannelRelay;
    const voiceNotes = yield* VoiceNotes.make;

    const pollers = yield* FiberMap.make<BotId>();
    // What each running poller was started with; never logged, it holds the token.
    const running = new Map<BotId, string>();
    let knownBots = new Set<BotId>();
    const reconcileLock = yield* Semaphore.make(1);

    const readToken = (botId: BotId) =>
      secrets.get(tokenSecretName(botId)).pipe(
        Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
        Effect.mapError(
          (cause) =>
            new BotError({ message: "The Telegram token could not be read.", botId, cause }),
        ),
      );

    const poll = Effect.fn("TelegramChannel.poll")(function* (botId: BotId, config: PollerConfig) {
      const api = TelegramBotApi.make(client, config.token);
      const replies = yield* FiberSet.make();
      const conversation = (chatId: number): BotChannelRelay.ChannelConversation => ({
        send: (text) =>
          api
            .sendMessage(chatId, text)
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("could not send a Telegram reply", { botId, error }),
              ),
            ),
        sendFile: (file) =>
          api
            .sendFile(chatId, file)
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("could not send a Telegram file", { botId, error }),
              ),
            ),
        whileBusy: (self) =>
          Effect.scoped(
            Effect.gen(function* () {
              const typing = api.sendTyping(chatId).pipe(Effect.ignore);
              yield* typing;
              yield* typing.pipe(Effect.delay(TYPING_REFRESH), Effect.forever, Effect.forkScoped);
              return yield* self;
            }),
          ),
      });

      /** `null` once the owner has been told why the file was not downloaded. */
      const download = Effect.fn("TelegramChannel.download")(function* (
        ref: { readonly file_id: string; readonly file_size?: number | undefined },
        limit: number,
        chat: BotChannelRelay.ChannelConversation,
      ) {
        const bytes =
          ref.file_size !== undefined && ref.file_size > limit
            ? null
            : yield* api
                .downloadFile(ref.file_id, limit)
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("could not download a Telegram file", { botId, error }).pipe(
                      Effect.andThen(chat.send(DOWNLOAD_FAILED_NOTE)),
                      Effect.as("failed" as const),
                    ),
                  ),
                );
        if (bytes === "failed") return null;
        if (bytes === null) yield* chat.send(fileTooLargeNote(limit));
        return bytes;
      });

      /** The transcript, or `null` once the owner has been told why there is none. */
      const hear = Effect.fn("TelegramChannel.hear")(function* (
        voice: NonNullable<ReturnType<typeof voiceNote>>,
        chat: BotChannelRelay.ChannelConversation,
      ) {
        if (voice.duration > VoiceNotes.MAX_VOICE_NOTE_SECONDS) {
          yield* chat.send(VoiceNotes.VOICE_TOO_LONG_NOTE);
          return null;
        }
        const route = yield* voiceNotes.route;
        if (route === null) {
          yield* chat.send(VoiceNotes.VOICE_SETUP_NOTE);
          return null;
        }
        const bytes = yield* download(voice, TelegramBotApi.TELEGRAM_DOWNLOAD_LIMIT_BYTES, chat);
        if (bytes === null) return null;
        const heard = yield* chat.whileBusy(voiceNotes.hear(route, bytes));
        if ("note" in heard) {
          yield* chat.send(heard.note);
          return null;
        }
        return heard.transcript;
      });

      const receive = Effect.fn("TelegramChannel.receive")(function* (
        message: TelegramBotApi.TelegramMessage,
      ) {
        // Private chats only: a group's messages are not the owner speaking.
        if (message.chat.type !== "private" || message.from === undefined) {
          yield* Effect.logDebug("ignored a Telegram message outside a private chat", { botId });
          return;
        }
        const senderId = String(message.from.id);
        const owner = config.owners.has(senderId);
        const chat = conversation(message.chat.id);
        const attached = attachedFile(message);
        const voice = voiceNote(message);
        let text = message.text ?? message.caption;
        if (attached === null && voice === null && text === undefined) {
          if (owner) yield* chat.send(UNSUPPORTED_MESSAGE_NOTE);
          return;
        }
        // A stranger's voice note or file is never downloaded; the relay drops the message.
        if (voice !== null && owner) {
          const transcript = yield* hear(voice, chat);
          if (transcript === null) return;
          const spoken = `${VoiceNotes.VOICE_NOTE_PREFIX} ${transcript}`;
          text = text === undefined ? spoken : `${text}\n\n${spoken}`;
        }
        const files: Array<BotChannelRelay.ChannelFile> = [];
        if (attached !== null && owner) {
          const bytes = yield* download(attached.ref, inboundFileLimit(attached.kind), chat);
          if (bytes === null) return;
          files.push({
            kind: attached.kind,
            name: attached.name,
            mimeType: attached.mimeType,
            bytes,
          });
        }
        const awaitReply = yield* relay.accept(
          {
            botId,
            channel: "telegram",
            chatId: String(message.chat.id),
            messageId: String(message.message_id),
            senderId,
            text: text ?? "",
            files,
          },
          config.owners,
          chat,
        );
        yield* FiberSet.run(replies, awaitReply);
      });

      const press = Effect.fn("TelegramChannel.press")(function* (
        query: TelegramBotApi.TelegramCallbackQuery,
      ) {
        const parsed = parseCallbackData(query.data);
        const result =
          parsed === null
            ? null
            : yield* relay.press(
                { botId, channel: "telegram", senderId: String(query.from.id), ...parsed },
                config.owners,
              );
        yield* api
          .answerCallbackQuery(query.id, result?.text ?? "")
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("could not answer a Telegram button press", { botId, error }),
            ),
          );
        if (result?.settled !== true || query.message === undefined) return;
        const original = query.message.text ?? "";
        yield* api
          .editMessageText(
            query.message.chat.id,
            query.message.message_id,
            original.length === 0 ? result.text : `${original}\n\n${result.text}`,
          )
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("could not update a Telegram prompt", { botId, error }),
            ),
          );
      });

      const post = (prompt: BotChannelRelay.ChannelPrompt) =>
        Effect.forEach(
          config.owners,
          (owner) =>
            api
              .sendButtons(
                Number(owner),
                prompt.text,
                prompt.choices.map((choice, index) => ({
                  text: choice,
                  data: `${CALLBACK_PREFIX}${prompt.key}:${index}`,
                })),
              )
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("could not post a request to a Telegram owner", {
                    botId,
                    error,
                  }),
                ),
              ),
          { discard: true },
        );
      yield* relay.watchRequests(botId, post).pipe(Effect.forkScoped);

      let offset: number | undefined;
      let failures = 0;
      while (true) {
        const updates = yield* api.getUpdates(offset).pipe(
          Effect.tap(() => Effect.sync(() => (failures = 0))),
          Effect.catch((error) => {
            failures += 1;
            const delay =
              error.retryAfterSeconds === undefined
                ? Duration.min(
                    Duration.times(RETRY_DELAY, 2 ** Math.min(failures - 1, 6)),
                    MAX_RETRY_DELAY,
                  )
                : Duration.seconds(error.retryAfterSeconds);
            return Effect.logWarning("Telegram polling failed; retrying", {
              botId,
              error,
              retryInMs: Duration.toMillis(delay),
            }).pipe(Effect.andThen(Effect.sleep(delay)), Effect.as([]));
          }),
        );
        for (const update of updates) {
          // Acknowledged on the next poll; a redelivery after a restart is caught by the relay.
          offset = update.update_id + 1;
          if (update.message !== undefined) yield* receive(update.message);
          // Presses run in order, so a second press sees the first one's answer.
          if (update.callback_query !== undefined) yield* press(update.callback_query);
        }
      }
    }, Effect.scoped);

    const desiredConfig = Effect.fnUntraced(function* (bot: Bot) {
      const telegram = bot.channels?.telegram;
      // A bot that moved away polls from where it runs now: two pollers would split its updates.
      if (bot.home !== undefined) return null;
      if (telegram === undefined || !telegram.enabled || telegram.ownerUserIds.length === 0) {
        return null;
      }
      const token = yield* readToken(bot.id);
      if (Option.isNone(token)) return null;
      return { token: token.value, owners: new Set(telegram.ownerUserIds.map(String)) };
    });

    const reconcile = (bots: ReadonlyArray<Bot>) =>
      reconcileLock.withPermits(1)(
        Effect.gen(function* () {
          const present = new Set(bots.map((bot) => bot.id));
          for (const botId of knownBots) {
            if (present.has(botId)) continue;
            // A deleted bot's token goes with it.
            yield* secrets.remove(tokenSecretName(botId)).pipe(Effect.ignoreCause({ log: true }));
          }
          knownBots = present;
          for (const bot of bots) {
            const config = yield* desiredConfig(bot).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Telegram channel stays off", { botId: bot.id, error }).pipe(
                  Effect.as(null),
                ),
              ),
            );
            const key =
              config === null ? null : `${config.token}\n${[...config.owners].sort().join(",")}`;
            if (key === (running.get(bot.id) ?? null)) continue;
            if (config === null || key === null) {
              running.delete(bot.id);
              yield* FiberMap.remove(pollers, bot.id);
              yield* Effect.logInfo("Telegram channel stopped", { botId: bot.id });
              continue;
            }
            running.set(bot.id, key);
            yield* FiberMap.run(pollers, bot.id, poll(bot.id, config));
            yield* Effect.logInfo("Telegram channel started", { botId: bot.id });
          }
          for (const botId of running.keys()) {
            if (present.has(botId)) continue;
            running.delete(botId);
            yield* FiberMap.remove(pollers, botId);
            yield* Effect.logInfo("Telegram channel stopped", { botId });
          }
        }),
      );

    yield* botStore.streamChanges.pipe(Stream.runForEach(reconcile), Effect.forkScoped);

    const tokenStatus: TelegramChannel["Service"]["tokenStatus"] = Effect.fn(
      "TelegramChannel.tokenStatus",
    )(function* (id) {
      yield* botStore.get(id);
      return { id, tokenSet: Option.isSome(yield* readToken(id)) };
    });

    const setToken: TelegramChannel["Service"]["setToken"] = Effect.fn("TelegramChannel.setToken")(
      function* (input) {
        yield* botStore.get(input.id);
        yield* (
          input.token === null
            ? secrets.remove(tokenSecretName(input.id))
            : secrets.set(tokenSecretName(input.id), new TextEncoder().encode(input.token))
        ).pipe(
          Effect.mapError(
            (cause) =>
              new BotError({
                message: "The Telegram token could not be saved.",
                botId: input.id,
                cause,
              }),
          ),
        );
        yield* reconcile(yield* botStore.list);
        return { id: input.id, tokenSet: input.token !== null };
      },
    );

    return { tokenStatus, setToken } satisfies TelegramChannel["Service"];
  }),
);
