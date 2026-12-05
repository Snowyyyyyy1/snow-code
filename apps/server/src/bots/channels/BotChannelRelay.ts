import {
  BotError,
  type BotId,
  type ChatAttachment,
  ChatAttachmentId,
  CommandId,
  isProviderSendTurnSupportedImageMimeType,
  MessageId,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  attachmentFileExtension,
  createAttachmentId,
  resolveAttachmentPath,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { matchesImageSignature, safeName } from "../../guest/guestAttachments.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as BotStore from "../BotStore.ts";

/** The reply that tells the relay to send nothing. */
export const NO_REPLY = "NO_REPLY";
export const NOT_OWNER_NOTICE = "Only the bot's owner can answer this.";
export const ALREADY_ANSWERED_NOTICE = "This request was already answered.";
const NO_LONGER_WAITING_NOTICE = "This request is no longer waiting for an answer.";
const ANSWER_FAILED_NOTICE = "The answer could not be sent. Answer it in Snow Code.";

const WAIT_SLICE_MS = 60_000;
// Telegram allows 4096; the rest leaves room for the outcome appended on answer.
const PROMPT_TEXT_LIMIT = 3500;
const REQUEST_KEY_LENGTH = 24;

/** A file sent into or out of a channel. An `image` that is not a supported image is stored as a file. */
export interface ChannelFile {
  readonly kind: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

/** A message a channel received, already parsed by its adapter. */
export interface ChannelMessage {
  readonly botId: BotId;
  readonly channel: string;
  readonly chatId: string;
  /** Unique within `chatId` on the platform; a redelivery carries the same id. */
  readonly messageId: string;
  readonly senderId: string;
  readonly text: string;
  /** Downloaded only for an owner; the adapter enforces the size limits. */
  readonly files: ReadonlyArray<ChannelFile>;
}

/** How the relay answers in the chat a message came from. */
export interface ChannelConversation {
  readonly send: (text: string) => Effect.Effect<void>;
  readonly sendFile: (file: ChannelFile) => Effect.Effect<void>;
  /** Shows the platform's busy indicator while `self` runs. */
  readonly whileBusy: <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/** A pending approval or question for the owner, with one button per choice. */
export interface ChannelPrompt {
  /** Names the request in a button's payload; the same request always gets the same key. */
  readonly key: string;
  readonly text: string;
  /** Empty when the request can only be answered in Snow Code. */
  readonly choices: ReadonlyArray<string>;
}

export interface ChannelPress {
  readonly botId: BotId;
  readonly channel: string;
  readonly senderId: string;
  readonly key: string;
  readonly choice: number;
}

/** `settled` means the prompt's buttons no longer do anything, so the channel shows `text` in their place. */
export interface ChannelPressResult {
  readonly text: string;
  readonly settled: boolean;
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
    /**
     * Posts each request the bot's main thread raises, and each approval its delegated tasks
     * raise, once per request while it runs. A delegated task's questions go to the bot instead.
     */
    readonly watchRequests: (
      botId: BotId,
      post: (prompt: ChannelPrompt) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    /** Answers a prompt's request with the pressed choice through the same command the app sends. */
    readonly press: (
      press: ChannelPress,
      owners: ReadonlySet<string>,
    ) => Effect.Effect<ChannelPressResult>;
  }
>()("t3/bots/channels/BotChannelRelay") {}

const channelCommandId = (message: ChannelMessage) =>
  CommandId.make(
    `channel:${message.channel}:${message.botId}:${message.chatId}:${message.messageId}`,
  );

type RequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "approval_request" | "user_input_request" }
>;

interface Choice {
  readonly label: string;
  readonly reply:
    | { readonly decision: ProviderApprovalDecision }
    | { readonly answers: ProviderUserInputAnswers };
}

const DEFAULT_APPROVAL_OPTIONS = [
  { decision: "accept", label: "Approve" },
  { decision: "decline", label: "Decline" },
] as const;

const APPROVAL_TITLES: Record<
  Extract<RequestItem, { readonly type: "approval_request" }>["requestKind"],
  string
> = {
  command: "Approve running a command?",
  "file-read": "Approve reading files?",
  "file-change": "Approve changing files?",
  "mcp-elicitation": "A tool is asking for input.",
  permission: "Approve a permission request?",
};

/** Only one single-choice question fits buttons; anything else is answered in the app. */
function describeRequest(item: RequestItem): { text: string; choices: ReadonlyArray<Choice> } {
  if (item.type === "approval_request") {
    return {
      text: [APPROVAL_TITLES[item.requestKind], item.prompt, item.reason]
        .filter((part) => part !== undefined && part.trim().length > 0)
        .join("\n\n"),
      choices: (item.options ?? DEFAULT_APPROVAL_OPTIONS).map((option) => ({
        label: option.label,
        reply: { decision: option.decision },
      })),
    };
  }
  const [only, ...others] = item.questions;
  const answerable =
    only !== undefined &&
    others.length === 0 &&
    only.multiSelect !== true &&
    only.options.length > 0;
  const questions = item.questions.map((question) => `${question.header}\n${question.question}`);
  return {
    text: [...questions, ...(answerable ? [] : ["Answer it in Snow Code."])].join("\n\n"),
    choices: answerable
      ? only.options.map((option) => ({
          label: option.label,
          // As the app answers: an option's value when it has one, else its label.
          reply: { answers: { [only.id]: option.value ?? option.label } },
        }))
      : [],
  };
}

const isRequestItem = (item: OrchestrationV2TurnItem): item is RequestItem =>
  item.type === "approval_request" || item.type === "user_input_request";

export const layer = Layer.effect(
  BotChannelRelay,
  Effect.gen(function* () {
    const botStore = yield* BotStore.BotStore;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const documents = yield* DocumentText.DocumentText;
    const digest = yield* Digest.Digest;

    // Keys of posted requests; a key missing after a restart is looked up in the main thread.
    const posted = new Map<
      string,
      { readonly botId: BotId; readonly threadId: ThreadId; readonly requestId: RuntimeRequestId }
    >();

    const requestKey = (threadId: ThreadId, requestId: RuntimeRequestId) =>
      digest
        .digest(Digest.sha256, new TextEncoder().encode(`${threadId}\n${requestId}`))
        .pipe(Effect.map((hash) => Hex.encode(hash).slice(0, REQUEST_KEY_LENGTH)));

    const readRequest = Effect.fnUntraced(function* (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) {
      const records = yield* threads.getThreadRecords(threadId, ["runtimeRequests", "turnItems"], {
        turnItemRequestIds: [requestId],
      });
      return {
        request: records.runtimeRequests.find((request) => request.id === requestId),
        item: records.turnItems.find(
          (item): item is RequestItem => isRequestItem(item) && item.requestId === requestId,
        ),
      };
    });

    const storeFile = Effect.fnUntraced(function* (threadId: ThreadId, file: ChannelFile) {
      const mimeType = file.mimeType.split(";", 1)[0]!.trim().toLowerCase();
      const image =
        file.kind === "image" &&
        isProviderSendTurnSupportedImageMimeType(mimeType) &&
        matchesImageSignature(mimeType, file.bytes);
      const name = safeName(file.name, image ? "image" : "file");
      const id = createAttachmentId(threadId, image ? undefined : attachmentFileExtension(name));
      if (id === null) return yield* new BotError({ message: "The thread has no attachment id." });
      const attachment: ChatAttachment = {
        type: image ? "image" : "file",
        id: ChatAttachmentId.make(id),
        name,
        mimeType:
          mimeType.length > 0 && mimeType.length <= 100 ? mimeType : "application/octet-stream",
        sizeBytes: file.bytes.byteLength,
      };
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      if (path === null) return yield* new BotError({ message: "The attachment has no path." });
      yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fs.writeFile(path, file.bytes);
      yield* documents.ensure(path);
      return attachment;
    });

    const sendAttachment = Effect.fnUntraced(function* (
      attachment: ChatAttachment,
      conversation: ChannelConversation,
    ) {
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      if (path === null) return;
      const bytes = yield* fs.readFile(path);
      yield* conversation.sendFile({
        kind: attachment.type === "image" ? "image" : "file",
        name: attachment.name,
        mimeType: attachment.mimeType,
        bytes,
      });
    });

    const reply = Effect.fn("BotChannelRelay.reply")(function* (input: {
      readonly projectId: Parameters<typeof threads.waitForThread>[0]["projectId"];
      readonly threadId: Parameters<typeof threads.waitForThread>[0]["threadId"];
      readonly runId: RunId;
    }) {
      while (true) {
        const waited = yield* threads.waitForThread({ ...input, timeoutMs: WAIT_SLICE_MS });
        const run = waited.run;
        if (waited.timedOut || run === null) continue;
        if (run.status !== "completed") {
          return { text: `The turn ended without a reply (${run.status}).`, attachments: [] };
        }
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
        const attachments = new Map(
          records.messages
            .filter((message) => message.runId === run.id && message.role === "assistant")
            .flatMap((message) => message.attachments)
            .map((attachment) => [attachment.id, attachment]),
        );
        return {
          // Without an assistant message the text is a placeholder written for a parent agent.
          text: result.messageId === null && result.turnItemId === null ? "" : result.text.trim(),
          attachments: [...attachments.values()],
        };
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
        const attachments = yield* Effect.forEach(message.files, (file) =>
          storeFile(shell.id, file),
        );
        const sent = yield* threads.sendToThread({
          projectId: shell.projectId,
          commandId,
          threadId: shell.id,
          messageId: MessageId.make(`channel-message:${commandId}`),
          text: message.text,
          attachments,
          // A running turn keeps going; this message gets its own turn and its own reply.
          mode: "queue",
          createdBy: "user",
          creationSource: "server",
        });
        return conversation
          .whileBusy(reply({ projectId: shell.projectId, threadId: shell.id, runId: sent.run.id }))
          .pipe(
            Effect.flatMap(({ text, attachments }) =>
              text === NO_REPLY
                ? Effect.void
                : Effect.gen(function* () {
                    if (text.length > 0) yield* conversation.send(text);
                    for (const attachment of attachments) {
                      yield* sendAttachment(attachment, conversation).pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning("could not send a reply attachment to its channel", {
                            ...context,
                            attachmentId: attachment.id,
                            cause,
                          }),
                        ),
                      );
                    }
                  }),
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

    const follows = Effect.fnUntraced(function* (
      botId: BotId,
      threadId: ThreadId,
      request: OrchestrationV2RuntimeRequest,
    ) {
      const { mainThreadId } = yield* botStore.get(botId);
      if (mainThreadId === null) return false;
      if (threadId === mainThreadId) return true;
      // DelegatedTaskQuestionReactor hands a delegated task's questions to the bot itself.
      if (request.kind === "user_input") return false;
      const shell = yield* threads.getThreadShell(threadId);
      return (
        shell !== null &&
        shell.lineage.relationshipToParent === "subagent" &&
        shell.lineage.rootThreadId === mainThreadId
      );
    });

    const watchRequests: BotChannelRelay["Service"]["watchRequests"] = (botId, post) => {
      const seen = new Set<RuntimeRequestId>();
      return threads.streamDomainEvents.pipe(
        Stream.runForEach((event) => {
          if (
            event.type !== "runtime-request.updated" ||
            event.payload.status !== "pending" ||
            event.payload.responseCapability.type === "not_resumable" ||
            event.payload.kind === "dynamic_tool_call" ||
            event.payload.kind === "auth_refresh" ||
            seen.has(event.payload.id)
          ) {
            return Effect.void;
          }
          const request = event.payload;
          return Effect.gen(function* () {
            if (!(yield* follows(botId, event.threadId, request))) return;
            const { item } = yield* readRequest(event.threadId, request.id);
            if (item === undefined) return;
            seen.add(request.id);
            const key = yield* requestKey(event.threadId, request.id);
            posted.set(key, { botId, threadId: event.threadId, requestId: request.id });
            const described = describeRequest(item);
            yield* post({
              key,
              text: described.text.slice(0, PROMPT_TEXT_LIMIT),
              choices: described.choices.map((choice) => choice.label),
            });
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("could not post a pending request to the bot's channel", {
                botId,
                requestId: request.id,
                cause,
              }),
            ),
          );
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("the bot's request watch stopped", { botId, cause }),
        ),
      );
    };

    const locate = Effect.fnUntraced(function* (botId: BotId, key: string) {
      const known = posted.get(key);
      if (known !== undefined) return known.botId === botId ? known : null;
      const { mainThreadId } = yield* botStore.get(botId);
      if (mainThreadId === null) return null;
      const { runtimeRequests } = yield* threads.getThreadRecords(
        mainThreadId,
        ["runtimeRequests"],
        { runtimeRequestStatuses: ["pending"] },
      );
      for (const request of runtimeRequests) {
        if ((yield* requestKey(mainThreadId, request.id)) === key) {
          return { botId, threadId: mainThreadId, requestId: request.id };
        }
      }
      return null;
    });

    const notPending = (
      request: OrchestrationV2RuntimeRequest | undefined,
    ): ChannelPressResult => ({
      text: request?.status === "resolved" ? ALREADY_ANSWERED_NOTICE : NO_LONGER_WAITING_NOTICE,
      settled: true,
    });

    const press: BotChannelRelay["Service"]["press"] = Effect.fn("BotChannelRelay.press")(
      function* (input, owners) {
        if (!owners.has(input.senderId)) {
          yield* Effect.logWarning("refused a channel answer from a sender who is not an owner", {
            botId: input.botId,
            channel: input.channel,
            senderId: input.senderId,
          });
          return { text: NOT_OWNER_NOTICE, settled: false };
        }
        const target = yield* locate(input.botId, input.key);
        if (target === null) return notPending(undefined);
        const { request, item } = yield* readRequest(target.threadId, target.requestId);
        if (request?.status !== "pending" || item === undefined) return notPending(request);
        const choice = describeRequest(item).choices[input.choice];
        if (choice === undefined) return { text: ANSWER_FAILED_NOTICE, settled: false };
        return yield* threads
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make(
              `channel:${input.channel}:${input.botId}:request:${target.requestId}:${input.choice}`,
            ),
            threadId: target.threadId,
            requestId: target.requestId,
            ...choice.reply,
          })
          .pipe(
            Effect.as<ChannelPressResult>({ text: `Answered: ${choice.label}`, settled: true }),
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                const now = yield* readRequest(target.threadId, target.requestId);
                if (now.request?.status !== "pending") return notPending(now.request);
                yield* Effect.logWarning("could not answer a request from a channel", {
                  botId: input.botId,
                  requestId: target.requestId,
                  cause,
                });
                return { text: ANSWER_FAILED_NOTICE, settled: false };
              }),
            ),
          );
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("could not answer a request from a channel", { cause }).pipe(
          Effect.as<ChannelPressResult>({ text: ANSWER_FAILED_NOTICE, settled: false }),
        ),
      ),
    );

    return { accept, watchRequests, press } satisfies BotChannelRelay["Service"];
  }),
);
