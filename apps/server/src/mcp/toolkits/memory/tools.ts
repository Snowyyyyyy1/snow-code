import {
  BotMemoryEntry,
  BotMemoryKey,
  BotMemoryType,
  MessageId,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as BotMemoryStore from "../../../bots/BotMemoryStore.ts";
import * as BotRecall from "../../../bots/BotRecall.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotMemoryStore.BotMemoryStore,
  ],
};

const MemorySummary = Schema.Struct({
  ...BotMemoryKey.fields,
  name: Schema.String,
  description: Schema.String,
  updatedAt: BotMemoryEntry.fields.updatedAt,
  source: BotMemoryEntry.fields.source,
});

const MemoryWriteTool = Tool.make("memory_write", {
  ...shared,
  description:
    "Save a fact, not an instruction, to this bot's memory. The same type and slug replaces it.",
  parameters: Schema.Struct({
    ...BotMemoryKey.fields,
    name: BotMemoryEntry.fields.name,
    description: BotMemoryEntry.fields.description,
    body: BotMemoryEntry.fields.body,
    type: BotMemoryType.annotate({
      description:
        "user: who they are. feedback: how to work. project. reference: where things are.",
    }),
  }),
  success: Schema.Struct({ ...BotMemoryKey.fields, created: Schema.Boolean }),
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessBotThread);

const MemoryReadTool = Tool.make("memory_read", {
  ...shared,
  description: "Read one of this bot's memories in full.",
  parameters: Schema.Struct(BotMemoryKey.fields),
  success: BotMemoryEntry,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessBotThread);

const MemoryListTool = Tool.make("memory_list", {
  ...shared,
  description: "List this bot's memories.",
  success: Schema.Struct({ memories: Schema.Array(MemorySummary) }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessBotThread);

const MemorySearchTool = Tool.make("memory_search", {
  ...shared,
  description: "Case-insensitive substring search over this bot's memories.",
  parameters: Schema.Struct({ query: TrimmedNonEmptyString }),
  success: Schema.Struct({
    matches: Schema.Array(Schema.Struct({ ...MemorySummary.fields, snippet: Schema.String })),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessBotThread);

const MemoryDeleteTool = Tool.make("memory_delete", {
  ...shared,
  description: "Delete one of this bot's memories.",
  parameters: Schema.Struct(BotMemoryKey.fields),
  success: BotMemoryKey,
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessBotThread);

export const isRecallTime = (value: string) =>
  /^\d{4}-\d{2}-\d{2}/.test(value) && !Number.isNaN(Date.parse(value));

const RecallDate = Schema.String.check(
  Schema.makeFilter(
    (value) => isRecallTime(value) || "Expected a date such as 2026-11-01, or an ISO time.",
  ),
);

const RecallThreadFields = {
  thread: Schema.String,
  threadId: ThreadId,
  title: Schema.String,
};
const RecallAuthor = Schema.Literals(["user", "agent", "system", "assistant"]);

const RecallTool = Tool.make("recall", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotRecall.BotRecall,
  ],
  description:
    "Search this bot's past threads, archived and subagent ones too: messages holding every query word, newest first. No query lists the threads by recent activity. With threadId, read that thread newest first; with messageId, the messages around it.",
  parameters: Schema.Struct({
    query: Schema.optional(Schema.String).annotate({
      description: "Words, each matched as a substring; Chinese splits into words.",
    }),
    from: Schema.optional(RecallDate).annotate({ description: "Inclusive date or time, UTC." }),
    to: Schema.optional(RecallDate).annotate({ description: "Inclusive date or time, UTC." }),
    limit: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
    ).annotate({ description: "Default 10." }),
    threadId: Schema.optional(ThreadId),
    before: Schema.optional(Schema.String).annotate({
      description: "With threadId: older than this messageId or time.",
    }),
    messageId: Schema.optional(MessageId),
    around: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
    ).annotate({ description: "Messages each side of messageId. Default 5." }),
  }),
  success: Schema.Union([
    Schema.Struct({
      hits: Schema.Array(
        Schema.Struct({
          ...RecallThreadFields,
          messageId: MessageId,
          author: RecallAuthor,
          at: Schema.String,
          snippet: Schema.String,
        }),
      ),
    }),
    Schema.Struct({
      threads: Schema.Array(
        Schema.Struct({
          ...RecallThreadFields,
          lastActivityAt: Schema.String,
          archived: Schema.Boolean,
          subagent: Schema.Boolean,
          messageCount: Schema.Number,
          preview: Schema.optional(Schema.String),
        }),
      ),
    }),
    Schema.Struct({
      ...RecallThreadFields,
      messages: Schema.Array(
        Schema.Struct({
          messageId: MessageId,
          author: RecallAuthor,
          at: Schema.String,
          text: Schema.String,
        }),
      ),
    }),
  ]),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessBotThread);

export const MemoryToolkit = Toolkit.make(
  MemoryWriteTool,
  MemoryReadTool,
  MemoryListTool,
  MemorySearchTool,
  MemoryDeleteTool,
  RecallTool,
);
