import { assert, describe, it } from "@effect/vitest";

import {
  isBotMainThreadHandoffIdentity,
  T3_CODE_COMPUTER_TOOL_INSTRUCTIONS,
  T3_CODE_COMPUTER_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## Snow Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## Snow Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      t3AcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## Snow Code devices",
    );
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});

describe("Bot main thread dispatch instructions", () => {
  const handoffIdentity = [
    "<snow_bot_identity>",
    'You are "Pip", a bot the user set up in Snow Code.',
    "<work_style>\nThis is your main thread with the user. Open the thread with t3_thread_launch.\n</work_style>",
    "</snow_bot_identity>",
  ].join("\n\n");

  const hereIdentity = [
    "<snow_bot_identity>",
    'You are "Pip", a bot the user set up in Snow Code.',
    "<work_style>\nThis is your main thread with the user. Do the work here. Open a separate thread only when the user asks for one.\n</work_style>",
    "</snow_bot_identity>",
  ].join("\n\n");

  const childBotIdentity = [
    "<snow_bot_identity>",
    'You are "Pip", a bot the user set up in Snow Code.',
    "</snow_bot_identity>",
  ].join("\n\n");

  it("detects only bot main threads whose work style hands work off via t3_thread_launch", () => {
    assert.isTrue(isBotMainThreadHandoffIdentity(handoffIdentity));
    assert.isFalse(isBotMainThreadHandoffIdentity(hereIdentity));
    assert.isFalse(isBotMainThreadHandoffIdentity(childBotIdentity));
    assert.isFalse(isBotMainThreadHandoffIdentity(undefined));
  });

  it("routes bot main thread handoff through t3_thread_launch without contradicting <work_style>", () => {
    const acpPrompt = t3AcpPromptWithInstructions({
      prompt: "Use Claude to inspect the repo.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        botIdentity: handoffIdentity,
      },
    });
    const cursorPrompt = t3OrchestrationPrompt({
      prompt: "Use Claude to inspect the repo.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      botIdentity: handoffIdentity,
    });
    const opencodePrompt = t3OrchestrationSystemPrompt(true, false, handoffIdentity) ?? "";

    for (const rendered of [acpPrompt, cursorPrompt, opencodePrompt]) {
      assert.include(rendered, "follow `<work_style>`");
      assert.include(rendered, "Use `t3_thread_launch` for dispatched work");
      assert.include(rendered, "`t3_thread_launch`'s `modelSelection`");
      assert.notInclude(rendered, "only when the user asks for a new thread");
      assert.notInclude(rendered, "Use `delegate_task` for another provider's model");
    }
  });

  it("keeps non-bot, bot-child, and workStyle=here orchestration instructions untouched", () => {
    for (const botIdentity of [undefined, childBotIdentity, hereIdentity]) {
      const acpPrompt = t3AcpPromptWithInstructions({
        prompt: "Fix the bug.",
        state: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: false,
          ...(botIdentity === undefined ? {} : { botIdentity }),
        },
      });
      assert.include(acpPrompt, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        t3OrchestrationSystemPrompt(true, false, botIdentity),
        T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      );
    }
    assert.equal(
      t3CodeOrchestrationInstructions({ botMainThreadHandoff: false }),
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
    );
  });
});

describe("T3 computer use instructions", () => {
  it("stays within the 450-byte budget and reaches providers only when computer access is active", () => {
    assert.isAtMost(Buffer.byteLength(T3_CODE_COMPUTER_TOOL_INSTRUCTIONS, "utf8"), 450);
    assert.isAtMost(
      Buffer.byteLength(T3_CODE_COMPUTER_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, "utf8"),
      450,
    );

    assert.include(
      t3OrchestrationSystemPrompt(true, false, undefined, true),
      T3_CODE_COMPUTER_TOOL_INSTRUCTIONS,
    );
    assert.notInclude(
      t3OrchestrationSystemPrompt(true, false, undefined, false),
      "## Snow Code computer use",
    );

    const acpWithComputer = t3AcpPromptWithInstructions({
      prompt: "Inspect Finder.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasComputerTools: true,
      },
    });
    assert.include(acpWithComputer, T3_CODE_COMPUTER_TOOL_INSTRUCTIONS);
  });
});
