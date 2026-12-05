import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type Bot,
  BotId,
  botThreadTag,
  EnvironmentId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  bots: [] as Bot[],
  shell: null as unknown,
  setBot: vi.fn(),
  toast: vi.fn(),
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
// No toaster is mounted in these tests; the failure toast is read at this seam.
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});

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
    workStyle: "threads",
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
const diary = { ...bot("00000000-0000-4000-8000-000000000003", "Diary"), private: true };

function setup(
  options: {
    readonly tagged?: Bot;
    readonly running?: boolean;
    readonly runtimeMode?: RuntimeMode;
  } = {},
) {
  state.bots = [scout, owl, diary];
  state.shell = {
    source: { tags: options.tagged ? [botThreadTag(options.tagged.id)] : [] },
    runtimeMode: options.runtimeMode ?? "auto",
    runtime: options.running ? { status: "running" } : null,
    pendingBackgroundTasks: [],
  };
  state.setBot.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  state.toast.mockReset();
}

const refusal = (message: string) =>
  AsyncResult.failure<void, Error>(Cause.fail(new Error(message)));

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

  it("explains that a private bot does not run on a full-access thread", async () => {
    setup({ runtimeMode: "full-access" });
    state.setBot.mockResolvedValue(refusal("Diary is private, and a private bot's threads..."));
    await using screen = await render(<Picker />);
    await userEvent.click(screen.getByRole("button", { name: "Pick a bot" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Diary" }));
    await vi.waitFor(() =>
      expect(state.toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Could not change the bot",
          description:
            "Diary is private, and a private bot's threads don't run in full access. Switch this thread to Auto or lower first.",
        }),
      ),
    );
  });

  it("shows the server's reason for any other refusal", async () => {
    setup();
    state.setBot.mockResolvedValue(refusal("Thread thread-1 is deleted."));
    await using screen = await render(<Picker />);
    await userEvent.click(screen.getByRole("button", { name: "Pick a bot" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Owl" }));
    await vi.waitFor(() =>
      expect(state.toast).toHaveBeenCalledWith(
        expect.objectContaining({ description: "Thread thread-1 is deleted." }),
      ),
    );
  });

  it("is absent while the environment has no bots", async () => {
    setup();
    state.bots = [];
    await using screen = await render(<Picker />);
    expect(screen.container.querySelector("[data-composer-bot-picker]")).toBeNull();
  });
});
