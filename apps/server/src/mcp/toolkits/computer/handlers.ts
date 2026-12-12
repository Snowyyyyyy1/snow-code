import * as Effect from "effect/Effect";

import * as ComputerUseService from "../../../computer/ComputerUseService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ComputerCallToolkit, ComputerListToolkit, ComputerToolkit } from "./tools.ts";

const requireComputerAccess = McpInvocationContext.requireThreadMcpCapability("computer").pipe(
  Effect.mapError(
    () =>
      // oxlint-disable-next-line t3code/require-error-cause -- tool failure is encoded to the agent; this instruction replaces the capability denial
      new ComputerUseService.ComputerUseError({
        code: "DRIVER_UNAVAILABLE",
        reason:
          "Computer use is unavailable or turned off for this environment. Ensure cua-driver is installed and enable Computer Use in Settings > Devices; it applies when the agent session next starts.",
      }),
  ),
);

const handlers = {
  computer_list_tools: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireComputerAccess;
      const computer = yield* ComputerUseService.ComputerUseService;
      return yield* computer.listTools({
        threadId: scope.thread.threadId,
        names: input.names,
        query: input.query,
      });
    }),
  ),
  computer_call: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireComputerAccess;
      const computer = yield* ComputerUseService.ComputerUseService;
      return yield* computer.callTool({
        threadId: scope.thread.threadId,
        tool: input.tool.trim(),
        arguments: input.arguments,
        allowForeground: input.allowForeground,
      });
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ComputerToolkit.tools>;

export const layerList = McpToolAccess.toLayer(ComputerListToolkit, {
  computer_list_tools: handlers.computer_list_tools,
});

export const layerCall = McpToolAccess.toLayer(ComputerCallToolkit, {
  computer_call: handlers.computer_call,
});
