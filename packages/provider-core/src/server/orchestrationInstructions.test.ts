import { assert, describe, it } from "@effect/vitest";

import {
  isBotMainThreadHandoffIdentity,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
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
  it.each([
    ["device", "## Snow Code devices"],
    ["browser", "## Snow Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## Snow Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## Snow Code browser",
      );
    }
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
        hasBrowserTools: false,
        botIdentity: handoffIdentity,
      },
    });
    const cursorPrompt = t3OrchestrationPrompt({
      prompt: "Use Claude to inspect the repo.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
      botIdentity: handoffIdentity,
    });
    const opencodePrompt = t3OrchestrationSystemPrompt(true, false, false, handoffIdentity) ?? "";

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
          hasBrowserTools: false,
          ...(botIdentity === undefined ? {} : { botIdentity }),
        },
      });
      assert.include(acpPrompt, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        t3OrchestrationSystemPrompt(true, false, false, botIdentity),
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
      t3OrchestrationSystemPrompt(true, false, false, undefined, true),
      T3_CODE_COMPUTER_TOOL_INSTRUCTIONS,
    );
    assert.notInclude(
      t3OrchestrationSystemPrompt(true, false, false, undefined, false),
      "## Snow Code computer use",
    );

    const acpWithComputer = t3AcpPromptWithInstructions({
      prompt: "Inspect Finder.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        hasComputerTools: true,
      },
    });
    assert.include(acpWithComputer, T3_CODE_COMPUTER_TOOL_INSTRUCTIONS);
  });
});
