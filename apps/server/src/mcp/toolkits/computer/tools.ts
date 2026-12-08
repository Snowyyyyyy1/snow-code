import { ComputerUseVirtualDisplayMode, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ComputerUseService from "../../../computer/ComputerUseService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ComputerUseService.ComputerUseService,
];

const ComputerToolFailure = Schema.Union([
  ComputerUseService.ComputerUseError,
  OrchestratorMcpFailure,
]);

const ComputerToolDescriptorSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  inputSchema: Schema.optional(Schema.Unknown),
});

const ComputerListResultSchema = Schema.Struct({
  available: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  virtualDisplayMode: ComputerUseVirtualDisplayMode,
  workflow: Schema.String,
  tools: Schema.Array(ComputerToolDescriptorSchema),
});

const ComputerCallContentBlockSchema = Schema.Struct({
  type: Schema.Literals(["text", "image"]),
  text: Schema.optional(Schema.String),
  data: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
});

const ComputerCallResultSchema = Schema.Struct({
  tool: Schema.String,
  isError: Schema.Boolean,
  content: Schema.Array(ComputerCallContentBlockSchema),
  structuredContent: Schema.optional(Schema.Unknown),
  createdDisplayId: Schema.optional(Schema.Number),
});

const ComputerListToolsTool = Tool.make("computer_list_tools", {
  description:
    "List local Cua Driver GUI tools and compact workflow. Pass names to fetch full inputSchema on demand.",
  parameters: Schema.Struct({
    names: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(20))),
    query: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  }),
  success: ComputerListResultSchema,
  failure: ComputerToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "List computer tools")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputer);

export const ComputerCallTool = Tool.make("computer_call", {
  description:
    "Call a Cua Driver GUI tool by name (background no-focus default). Set allowForeground=true only when user authorized focus takeover.",
  parameters: Schema.Struct({
    tool: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
    arguments: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    allowForeground: Schema.optional(Schema.Boolean),
  }),
  success: ComputerCallResultSchema,
  failure: ComputerToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Call computer tool")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputer);

export const ComputerListToolkit = Toolkit.make(ComputerListToolsTool);
export const ComputerCallToolkit = Toolkit.make(ComputerCallTool);
export const ComputerToolkit = Toolkit.make(ComputerListToolsTool, ComputerCallTool);
