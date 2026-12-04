import {
  type BotError,
  botIdFromThreadTags,
  MessageId,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as BotMemoryStore from "../../../bots/BotMemoryStore.ts";
import * as BotRecall from "../../../bots/BotRecall.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { isRecallTime, MemoryToolkit } from "./tools.ts";

// Read per call, not from the request scope, so a bot swapped mid-run never gets the old one's writes.
const callerBot = Effect.gen(function* () {
  const { caller } = yield* loadCaller();
  const botId = botIdFromThreadTags(caller?.tags);
  if (botId === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This thread has no bot, so it has no memories.",
    });
  }
  return botId;
});

// The calling thread, and the user message whose turn is writing when one is live.
const writerSource = Effect.gen(function* () {
  const { caller, threads } = yield* loadCaller();
  if (caller === undefined) return undefined;
  const records = yield* threads
    .getThreadRecords(caller.id, ["runs"], {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    })
    .pipe(Effect.option);
  const run = Option.isSome(records)
    ? ThreadManagementService.latestActiveRun(records.value)
    : undefined;
  return {
    threadId: caller.id,
    ...(run === undefined ? {} : { messageId: run.userMessageId }),
  };
});

const refused = (error: BotError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const startOf = (value: string) => DateTime.formatIso(DateTime.makeUnsafe(value));
// `to` is inclusive: a bare date covers its whole UTC day.
const endOf = (value: string) =>
  DateTime.formatIso(
    DateTime.add(
      DateTime.makeUnsafe(value),
      BARE_DATE.test(value) ? { days: 1 } : { milliseconds: 1 },
    ),
  );

const recallUnavailable = (error: BotRecall.BotRecallError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

export const layer = McpToolAccess.toLayer(MemoryToolkit, {
  recall: McpToolAccess.readsAsCaller((params) =>
    Effect.gen(function* () {
      const botId = yield* callerBot;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const recall = yield* BotRecall.BotRecall;
      const link = (thread: { readonly threadId: ThreadId; readonly title: string }) => ({
        thread: McpInvocationContext.threadLinkFor(scope, thread.threadId, thread.title),
        threadId: thread.threadId,
        title: thread.title,
      });

      if (params.messageId !== undefined) {
        const window = yield* recall
          .readAround(botId, { messageId: params.messageId, around: params.around ?? 5 })
          .pipe(Effect.mapError(recallUnavailable));
        if (window === null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "That message is not in this bot's threads.",
          });
        }
        return { ...link(window), messages: window.messages };
      }

      const input = {
        from: params.from === undefined ? undefined : startOf(params.from),
        until: params.to === undefined ? undefined : endOf(params.to),
        limit: params.limit ?? 10,
      };
      if (params.threadId !== undefined) {
        const before = params.before?.trim();
        const page = yield* recall
          .readThread(botId, {
            ...input,
            threadId: params.threadId,
            before:
              before === undefined || before === ""
                ? undefined
                : isRecallTime(before)
                  ? { at: startOf(before) }
                  : { messageId: MessageId.make(before) },
          })
          .pipe(Effect.mapError(recallUnavailable));
        if (page === null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "That thread or message is not in this bot's threads.",
          });
        }
        return { ...link(page), messages: page.messages };
      }
      const query = params.query?.trim() ?? "";
      if (query === "") {
        const threads = yield* recall
          .listThreads(botId, input)
          .pipe(Effect.mapError(recallUnavailable));
        return {
          threads: threads.map(
            ({ lastActivityAt, archived, subagent, messageCount, preview, ...thread }) => ({
              ...link(thread),
              lastActivityAt,
              archived,
              subagent,
              messageCount,
              ...(preview === undefined ? {} : { preview }),
            }),
          ),
        };
      }
      const hits = yield* recall
        .search(botId, { ...input, query })
        .pipe(Effect.mapError(recallUnavailable));
      return {
        hits: hits.map(({ messageId, author, at, snippet, ...thread }) => ({
          ...link(thread),
          messageId,
          author,
          at,
          snippet,
        })),
      };
    }),
  ),

  memory_write: McpToolAccess.actsAsCaller((entry) =>
    Effect.gen(function* () {
      const memories = yield* BotMemoryStore.BotMemoryStore;
      const botId = yield* callerBot;
      const source = yield* writerSource;
      const { created } = yield* memories
        .write(botId, entry, source === undefined ? {} : { source })
        .pipe(Effect.mapError(refused));
      return { type: entry.type, slug: entry.slug, created };
    }),
  ),
  memory_read: McpToolAccess.readsAsCaller((key) =>
    Effect.gen(function* () {
      const memories = yield* BotMemoryStore.BotMemoryStore;
      return yield* memories.read(yield* callerBot, key).pipe(Effect.mapError(refused));
    }),
  ),
  memory_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const memories = yield* BotMemoryStore.BotMemoryStore;
      const entries = yield* memories.list(yield* callerBot).pipe(Effect.mapError(refused));
      return {
        memories: entries.map(({ body: _body, ...summary }) => summary),
      };
    }),
  ),
  memory_search: McpToolAccess.readsAsCaller(({ query }) =>
    Effect.gen(function* () {
      const memories = yield* BotMemoryStore.BotMemoryStore;
      const matches = yield* memories
        .search(yield* callerBot, query)
        .pipe(Effect.mapError(refused));
      return { matches };
    }),
  ),
  memory_delete: McpToolAccess.actsAsCaller((key) =>
    Effect.gen(function* () {
      const memories = yield* BotMemoryStore.BotMemoryStore;
      yield* memories.delete(yield* callerBot, key).pipe(Effect.mapError(refused));
      return { type: key.type, slug: key.slug };
    }),
  ),
});
