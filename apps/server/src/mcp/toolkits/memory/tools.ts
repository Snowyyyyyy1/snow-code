import {
  BotMemoryEntry,
  BotMemoryKey,
  BotMemoryType,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as BotMemoryStore from "../../../bots/BotMemoryStore.ts";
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
});

const MemoryWriteTool = Tool.make("memory_write", {
  ...shared,
  description:
    "Save a fact, not an instruction, to this bot's memory. The same type and slug replaces it.",
  parameters: Schema.Struct({
    ...BotMemoryEntry.fields,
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

export const MemoryToolkit = Toolkit.make(
  MemoryWriteTool,
  MemoryReadTool,
  MemoryListTool,
  MemorySearchTool,
  MemoryDeleteTool,
);
