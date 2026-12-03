import {
  type Bot,
  BotError,
  type BotId,
  type BotTelegramTokenSetInput,
  type BotTelegramTokenStatus,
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

// Telegram shows "typing" for five seconds per call.
const TYPING_REFRESH = Duration.seconds(4);
const RETRY_DELAY = Duration.seconds(5);
const MAX_RETRY_DELAY = Duration.minutes(5);
export const TEXT_ONLY_NOTE = "Only text messages reach this bot for now.";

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

      const receive = Effect.fn("TelegramChannel.receive")(function* (
        message: TelegramBotApi.TelegramMessage,
      ) {
        // Private chats only: a group's messages are not the owner speaking.
        if (message.chat.type !== "private" || message.from === undefined) {
          yield* Effect.logDebug("ignored a Telegram message outside a private chat", { botId });
          return;
        }
        const senderId = String(message.from.id);
        if (message.text === undefined) {
          if (config.owners.has(senderId)) {
            yield* conversation(message.chat.id).send(TEXT_ONLY_NOTE);
          }
          return;
        }
        const awaitReply = yield* relay.accept(
          {
            botId,
            channel: "telegram",
            chatId: String(message.chat.id),
            messageId: String(message.message_id),
            senderId,
            text: message.text,
          },
          config.owners,
          conversation(message.chat.id),
        );
        yield* FiberSet.run(replies, awaitReply);
      });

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
        }
      }
    }, Effect.scoped);

    const desiredConfig = Effect.fnUntraced(function* (bot: Bot) {
      const telegram = bot.channels?.telegram;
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
