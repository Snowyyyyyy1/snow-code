import { type BotId, CommandId, MessageId, type RunId } from "@t3tools/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as BotStore from "../BotStore.ts";

/** The reply that tells the relay to send nothing. */
export const NO_REPLY = "NO_REPLY";

const WAIT_SLICE_MS = 60_000;

/** A message a channel received, already parsed by its adapter. */
export interface ChannelMessage {
  readonly botId: BotId;
  readonly channel: string;
  readonly chatId: string;
  /** Unique within `chatId` on the platform; a redelivery carries the same id. */
  readonly messageId: string;
  readonly senderId: string;
  readonly text: string;
}

/** How the relay answers in the chat a message came from. */
export interface ChannelConversation {
  readonly send: (text: string) => Effect.Effect<void>;
  /** Shows the platform's busy indicator while `self` runs. */
  readonly whileBusy: <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export class BotChannelRelay extends Context.Service<
  BotChannelRelay,
  {
    /**
     * Sends an owner's message to the bot's main thread, queued behind a running turn, and
     * returns the wait for that turn's reply. A sender outside `owners`, a message already
     * sent, or a bot without a main thread returns `Effect.void`. Call in arrival order and run
     * the returned waits concurrently, so a queued message is not held behind an earlier reply.
     */
    readonly accept: (
      message: ChannelMessage,
      owners: ReadonlySet<string>,
      conversation: ChannelConversation,
    ) => Effect.Effect<Effect.Effect<void>>;
  }
>()("t3/bots/channels/BotChannelRelay") {}

const channelCommandId = (message: ChannelMessage) =>
  CommandId.make(
    `channel:${message.channel}:${message.botId}:${message.chatId}:${message.messageId}`,
  );

export const layer = Layer.effect(
  BotChannelRelay,
  Effect.gen(function* () {
    const botStore = yield* BotStore.BotStore;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    const replyText = Effect.fn("BotChannelRelay.replyText")(function* (input: {
      readonly projectId: Parameters<typeof threads.waitForThread>[0]["projectId"];
      readonly threadId: Parameters<typeof threads.waitForThread>[0]["threadId"];
      readonly runId: RunId;
    }) {
      while (true) {
        const waited = yield* threads.waitForThread({ ...input, timeoutMs: WAIT_SLICE_MS });
        const run = waited.run;
        if (waited.timedOut || run === null) continue;
        if (run.status !== "completed") return `The turn ended without a reply (${run.status}).`;
        const records = yield* threads.getProjectThreadRecords(
          input,
          ["messages", "turnItems", "providerTurns"],
          {
            messageRoles: ["assistant"],
            messageRunIds: [run.id],
            turnItemRunIds: [run.id],
            turnItemTypes: [...SUBAGENT_RESULT_TURN_ITEM_TYPES],
            providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
          },
        );
        const result = subagentResultForRun(records, run);
        // Without an assistant message the text is a placeholder written for a parent agent.
        return result.messageId === null && result.turnItemId === null ? "" : result.text.trim();
      }
    });

    const accept: BotChannelRelay["Service"]["accept"] = Effect.fn("BotChannelRelay.accept")(
      function* (message, owners, conversation) {
        const context = {
          botId: message.botId,
          channel: message.channel,
          chatId: message.chatId,
          messageId: message.messageId,
        };
        if (!owners.has(message.senderId)) {
          yield* Effect.logWarning("dropped a channel message from a sender who is not an owner", {
            ...context,
            senderId: message.senderId,
          });
          return Effect.void;
        }
        const commandId = channelCommandId(message);
        if (yield* threads.hasReceipt(commandId)) {
          yield* Effect.logDebug("skipped a channel message already sent to the bot", context);
          return Effect.void;
        }
        const bot = yield* botStore.get(message.botId);
        const shell =
          bot.mainThreadId === null ? null : yield* threads.getThreadShell(bot.mainThreadId);
        if (shell === null) {
          yield* Effect.logWarning(
            "dropped a channel message: the bot has no main thread",
            context,
          );
          return Effect.void;
        }
        const sent = yield* threads.sendToThread({
          projectId: shell.projectId,
          commandId,
          threadId: shell.id,
          messageId: MessageId.make(`channel-message:${commandId}`),
          text: message.text,
          attachments: [],
          // A running turn keeps going; this message gets its own turn and its own reply.
          mode: "queue",
          createdBy: "user",
          creationSource: "server",
        });
        return conversation
          .whileBusy(
            replyText({ projectId: shell.projectId, threadId: shell.id, runId: sent.run.id }),
          )
          .pipe(
            Effect.flatMap((text) =>
              text === NO_REPLY || text.length === 0 ? Effect.void : conversation.send(text),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("could not relay a bot reply to its channel", {
                ...context,
                cause,
              }),
            ),
          );
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("could not send a channel message to the bot", { cause }).pipe(
          Effect.as(Effect.void),
        ),
      ),
    );

    return { accept } satisfies BotChannelRelay["Service"];
  }),
);
