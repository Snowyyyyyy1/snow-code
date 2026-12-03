import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import {
  type Bot,
  BotId,
  type BotMemoryEntry,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { BotsSettings } from "./BotsSettings";

const environmentId = EnvironmentId.make("laptop");

const scout: Bot = {
  id: BotId.make("00000000-0000-4000-8000-000000000001"),
  displayName: "Scout",
  avatar: { kind: "emoji", emoji: "🦉", color: "#6366f1" },
  persona: "Curious.",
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

const state = vi.hoisted(() => ({
  bots: [] as Bot[],
  memories: [] as BotMemoryEntry[],
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  writeMemory: vi.fn(),
  deleteMemory: vi.fn(),
}));

function setup() {
  state.bots = [scout];
  state.memories = [];
  state.create.mockReset();
  state.update.mockReset().mockReturnValue(Effect.succeed({ bot: scout }));
  state.remove.mockReset().mockReturnValue(Effect.succeed({ id: scout.id }));
  state.writeMemory
    .mockReset()
    .mockImplementation((_registry, { input }) => Effect.succeed({ entry: input.entry }));
  state.deleteMemory.mockReset();
}

// Stand-ins the mocked query below answers by name.
const BOTS = { query: "bots" };
const MEMORIES = { query: "memories" };
const TASKS = { query: "tasks" };
const allowed = Atom.make(true);
const providers = Atom.make<ReadonlyArray<ServerProvider>>([]);

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    environment: {
      environmentId,
      label: "Laptop",
      connection: { phase: "connected" },
      serverConfig: { environment: { platform: "linux", capabilities: {} } },
    },
  })) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const command = <C extends object>(base: C, run: unknown) => ({
    ...base,
    run,
    permissionAtom: () => allowed,
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      botsLive: (() => BOTS) as never,
      botMemories: (() => MEMORIES) as never,
      scheduledTasksLive: (() => TASKS) as never,
      providersValueAtom: (() => providers) as never,
      createBot: command(actual.serverEnvironment.createBot, state.create) as never,
      updateBot: command(actual.serverEnvironment.updateBot, state.update) as never,
      deleteBot: command(actual.serverEnvironment.deleteBot, state.remove) as never,
      writeBotMemory: command(actual.serverEnvironment.writeBotMemory, state.writeMemory) as never,
      deleteBotMemory: command(
        actual.serverEnvironment.deleteBotMemory,
        state.deleteMemory,
      ) as never,
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => ({
    data:
      request === BOTS
        ? { bots: state.bots }
        : request === MEMORIES
          ? { entries: state.memories }
          : request === TASKS
            ? { tasks: [] }
            : null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => DEFAULT_UNIFIED_SETTINGS) as never,
}));

describe("BotsSettings", () => {
  it("creates a bot and opens its editor", async () => {
    setup();
    const owl: Bot = { ...scout, id: BotId.make("00000000-0000-4000-8000-000000000002") };
    state.create.mockImplementation((_registry, { input }) => {
      const created = { ...owl, displayName: input.displayName };
      state.bots = [...state.bots, created];
      return Effect.succeed({ bot: created });
    });
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "New bot" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Owl");
    await userEvent.click(page.getByRole("button", { name: "Create bot" }));
    await vi.waitFor(() =>
      expect(state.create).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: {
          displayName: "Owl",
          avatar: { kind: "emoji", emoji: "🤖", color: "#6366f1" },
        },
      }),
    );
    await expect.element(page.getByRole("heading", { name: "Edit Owl" })).toBeVisible();
  });

  it("saves only the fields the editor changed", async () => {
    setup();
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Persona" }), "Patient and precise.");
    await userEvent.click(page.getByRole("switch", { name: "Primary bot" }));
    await userEvent.click(page.getByRole("button", { name: "Save bot" }));
    await vi.waitFor(() =>
      expect(state.update).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: scout.id, persona: "Patient and precise.", primary: true },
      }),
    );
  });

  it("makes a bot private from its editor", async () => {
    setup();
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const privateSwitch = page.getByRole("switch", { name: "Private" });
    await expect.element(privateSwitch).not.toBeChecked();
    await userEvent.click(privateSwitch);
    await userEvent.click(page.getByRole("button", { name: "Save bot" }));
    await vi.waitFor(() =>
      expect(state.update).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: scout.id, private: true },
      }),
    );
  });

  it("deletes a bot only after a confirm that says its threads stay", async () => {
    setup();
    await using screen = await render(
      <>
        <BotsSettings />
        <ConfirmDialogHost />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions for Scout" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await expect
      .element(
        page
          .getByRole("alertdialog")
          .getByText("Its threads stay, without the bot", { exact: false }),
      )
      .toBeVisible();
    expect(state.remove).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    await vi.waitFor(() =>
      expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: scout.id },
      }),
    );
  });

  it("adds a memory entry with a slug taken from its name", async () => {
    setup();
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Actions for Scout" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Memory" }));
    await expect.element(page.getByText("No memories yet.", { exact: false })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Add memory" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Prefers pnpm");
    await userEvent.fill(page.getByRole("textbox", { name: "Description" }), "Use pnpm, never npm");
    await userEvent.click(page.getByRole("button", { name: "Save memory" }));
    await vi.waitFor(() =>
      expect(state.writeMemory).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: {
          botId: scout.id,
          entry: {
            type: "user",
            slug: "prefers-pnpm",
            name: "Prefers pnpm",
            description: "Use pnpm, never npm",
            body: "",
          },
        },
      }),
    );
  });
});
