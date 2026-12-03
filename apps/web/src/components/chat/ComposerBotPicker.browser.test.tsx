import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type Bot, BotId, botThreadTag, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  bots: [] as Bot[],
  shell: null as unknown,
  setBot: vi.fn(),
}));

vi.mock(import("../../state/bots"), async (original) => ({
  ...(await original()),
  useEnvironmentBots: (() => state.bots) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShell: (() => state.shell) as never,
}));
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => state.setBot) as never,
}));

import "~/index.css";
import { render } from "../../../test/render";
import { ComposerBotPicker } from "./ComposerBotPicker";

const environmentId = EnvironmentId.make("laptop");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));

function bot(id: string, displayName: string): Bot {
  return {
    id: BotId.make(id),
    displayName,
    avatar: { kind: "emoji", emoji: "🦉", color: "#6366f1" },
    persona: "",
    rules: "",
    modelChain: [],
    primary: false,
    private: false,
    mainThreadId: null,
    capabilities: {
      skills: "inherit",
      mcp: "inherit",
      tools: "inherit",
      skillAllow: [],
      mcpAllow: [],
      toolAllow: [],
    },
    toolPermissions: {},
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

const scout = bot("00000000-0000-4000-8000-000000000001", "Scout");
const owl = bot("00000000-0000-4000-8000-000000000002", "Owl");

function setup(options: { readonly tagged?: Bot; readonly running?: boolean } = {}) {
  state.bots = [scout, owl];
  state.shell = {
    source: { tags: options.tagged ? [botThreadTag(options.tagged.id)] : [] },
    runtime: options.running ? { status: "running" } : null,
    pendingBackgroundTasks: [],
  };
  state.setBot.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
}

function Picker() {
  return (
    <ComposerBotPicker
      environmentId={environmentId}
      threadRef={threadRef}
      size="sm"
      hidden={false}
      disabled={false}
    />
  );
}

describe("ComposerBotPicker", () => {
  it("tags the thread with the chosen bot", async () => {
    setup();
    await using screen = await render(<Picker />);
    await userEvent.click(screen.getByRole("button", { name: "Pick a bot" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Owl" }));
    await vi.waitFor(() =>
      expect(state.setBot).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId: threadRef.threadId, botId: owl.id },
      }),
    );
  });

  it("clears the bot with None", async () => {
    setup({ tagged: scout });
    await using screen = await render(<Picker />);
    await userEvent.click(screen.getByRole("button", { name: "Bot: Scout" }));
    await expect.element(page.getByRole("menuitemradio", { name: "Scout" })).toBeChecked();
    await userEvent.click(page.getByRole("menuitemradio", { name: "None" }));
    await vi.waitFor(() =>
      expect(state.setBot).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { threadId: threadRef.threadId, botId: null },
      }),
    );
  });

  it("blocks a switch while work runs and says why", async () => {
    setup({ tagged: scout, running: true });
    await using screen = await render(<Picker />);
    await userEvent.click(screen.getByRole("button", { name: "Bot: Scout" }));
    await expect
      .element(page.getByText("You can change the bot when it finishes.", { exact: false }))
      .toBeVisible();
    await expect.element(page.getByRole("menuitemradio", { name: "None" })).toBeDisabled();
  });

  it("is absent while the environment has no bots", async () => {
    setup();
    state.bots = [];
    await using screen = await render(<Picker />);
    expect(screen.container.querySelector("[data-composer-bot-picker]")).toBeNull();
  });
});
