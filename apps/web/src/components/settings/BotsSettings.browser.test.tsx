import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import {
  BOT_AVATAR_IMAGE_MAX_BYTES,
  type Bot,
  BotId,
  type BotMemoryEntry,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { updateClientSettings } from "../../hooks/useSettings";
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

const state = vi.hoisted(() => ({
  bots: [] as Bot[],
  memories: [] as BotMemoryEntry[],
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  writeMemory: vi.fn(),
  deleteMemory: vi.fn(),
  createGroup: vi.fn(),
  importNowledge: vi.fn(),
  upload: vi.fn(),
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
  state.createGroup.mockReset();
  state.importNowledge.mockReset();
  state.upload.mockReset().mockResolvedValue({ attachmentId: "pending-1" });
}

// Stand-ins the mocked query below answers by name.
const BOTS = { query: "bots" };
const MEMORIES = { query: "memories" };
const TASKS = { query: "tasks" };
const GROUPS = { query: "groups" };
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
      botGroups: (() => GROUPS) as never,
      providersValueAtom: (() => providers) as never,
      createBot: command(actual.serverEnvironment.createBot, state.create) as never,
      updateBot: command(actual.serverEnvironment.updateBot, state.update) as never,
      deleteBot: command(actual.serverEnvironment.deleteBot, state.remove) as never,
      writeBotMemory: command(actual.serverEnvironment.writeBotMemory, state.writeMemory) as never,
      deleteBotMemory: command(
        actual.serverEnvironment.deleteBotMemory,
        state.deleteMemory,
      ) as never,
      createBotGroup: command(actual.serverEnvironment.createBotGroup, state.createGroup) as never,
      importNowledgeBot: command(
        actual.serverEnvironment.importNowledgeBot,
        state.importNowledge,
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
            : request === GROUPS
              ? { groups: [] }
              : null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../lib/attachmentUploadQueue"), async (original) => ({
  ...(await original()),
  uploadStandaloneImage: state.upload,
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

  it("sizes the bot from a slider kept on this device, and resets it", async () => {
    setup();
    onTestFinished(() => updateClientSettings({ threadBotSize: 56 }));
    await using screen = await render(<BotsSettings />);
    const preview = screen.getByTestId("bot-size-preview").element() as HTMLElement;
    const face = () => preview.firstElementChild!.getBoundingClientRect().width;
    const slider = page.getByRole("slider", { name: "Bot size" });
    await expect.element(slider).toHaveValue("56");
    expect(face()).toBe(56);

    (slider.element() as HTMLInputElement).focus();
    await userEvent.keyboard("{End}");
    await expect.poll(face).toBe(80);
    await userEvent.keyboard("{Home}");
    await expect.poll(face).toBe(32);
    expect(preview.getBoundingClientRect().height).toBe(80);

    await userEvent.click(page.getByRole("button", { name: "Reset bot size to default" }));
    await expect.poll(face).toBe(56);
    await expect.element(slider).toHaveValue("56");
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

  it("keeps an uploaded picture while switching avatar kinds, and saves it", async () => {
    setup();
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await userEvent.click(page.getByRole("button", { name: "Picture" }));
    await userEvent.upload(
      page.getByLabelText("Picture file"),
      new File(["png"], "owl.png", { type: "image/png" }),
    );
    await expect.element(page.getByRole("button", { name: "Remove picture" })).toBeVisible();
    expect(state.upload).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ environmentId, mimeType: "image/png" }),
    );
    await userEvent.click(page.getByRole("button", { name: "Emoji" }));
    await expect.element(page.getByRole("textbox", { name: "Emoji" })).toHaveValue("🦉");
    await userEvent.click(page.getByRole("button", { name: "Picture" }));
    await userEvent.click(page.getByRole("button", { name: "Save bot" }));
    await vi.waitFor(() =>
      expect(state.update).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: scout.id, avatar: { kind: "image", assetId: "pending-1" } },
      }),
    );
  });

  it("refuses a picture over the size limit, and removing a picture returns to the emoji", async () => {
    setup();
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await userEvent.click(page.getByRole("button", { name: "Picture" }));
    const file = page.getByLabelText("Picture file");
    await userEvent.upload(
      file,
      new File([new Uint8Array(BOT_AVATAR_IMAGE_MAX_BYTES + 1)], "huge.png", { type: "image/png" }),
    );
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Pick a picture of 2 MB or less.");
    expect(state.upload).not.toHaveBeenCalled();
    await userEvent.upload(file, new File(["png"], "owl.png", { type: "image/png" }));
    await userEvent.click(page.getByRole("button", { name: "Remove picture" }));
    await expect.element(page.getByRole("textbox", { name: "Emoji" })).toHaveValue("🦉");
    await userEvent.click(page.getByRole("button", { name: "Save bot" }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(state.update).not.toHaveBeenCalled();
  });

  it("shows a character's letter and offers no characters in a build without a renderer", async () => {
    setup();
    state.bots = [{ ...scout, avatar: { kind: "character", shape: "owl", color: "moss" } }];
    await using screen = await render(<BotsSettings />);
    await expect.element(screen.getByText("S", { exact: true }).first()).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await expect.element(page.getByRole("button", { name: "Emoji" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Character" })).not.toBeInTheDocument();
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

  it("changes where the bot works, starting from opening a thread for any work", async () => {
    setup();
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await expect
      .element(page.getByRole("radio", { name: "Open a thread for any work" }))
      .toBeChecked();
    await userEvent.click(page.getByText("Quick work here, longer work in a thread"));
    await userEvent.click(page.getByRole("button", { name: "Save bot" }));
    await vi.waitFor(() =>
      expect(state.update).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: scout.id, workStyle: "mixed" },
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

  it("creates a group chat from bots that are not private", async () => {
    setup();
    const owl: Bot = {
      ...scout,
      id: BotId.make("00000000-0000-4000-8000-000000000002"),
      displayName: "Owl",
    };
    const hidden: Bot = {
      ...scout,
      id: BotId.make("00000000-0000-4000-8000-000000000003"),
      displayName: "Hidden",
      private: true,
    };
    state.bots = [scout, owl, hidden];
    state.createGroup.mockImplementation((_registry, { input }) =>
      Effect.succeed({ group: { ...input, id: "group", threadId: "thread", memberThreads: {} } }),
    );
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "New group chat" }));
    const dialog = page.getByRole("dialog");
    await userEvent.fill(dialog.getByRole("textbox", { name: "Title" }), "Team");
    await expect.element(dialog.getByText("Hidden")).not.toBeInTheDocument();
    const create = dialog.getByRole("button", { name: "Create group chat" });
    await userEvent.click(dialog.getByRole("checkbox").nth(1));
    await expect.element(create).toBeDisabled();
    await userEvent.click(dialog.getByRole("checkbox").nth(0));
    await userEvent.click(dialog.getByRole("combobox", { name: "Who answers" }));
    await userEvent.click(page.getByRole("option", { name: "Bots take turns" }));
    await userEvent.click(create);
    await vi.waitFor(() =>
      expect(state.createGroup).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { title: "Team", members: [scout.id, owl.id], mode: "round-robin" },
      }),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });

  it("imports a Nowledge Mem export from a server path into the chosen bot", async () => {
    setup();
    state.importNowledge.mockReturnValue(
      Effect.succeed({ imported: [{ source: "m1", target: "user/likes-tea" }], skipped: [] }),
    );
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Import" }).nth(1));
    const dialog = page.getByRole("dialog");
    await expect
      .element(dialog.getByRole("heading", { name: "Import Nowledge Mem export" }))
      .toBeVisible();
    await userEvent.fill(dialog.getByRole("textbox", { name: "Export file" }), " /srv/mem.json ");
    await userEvent.click(dialog.getByRole("button", { name: "Import" }));
    await vi.waitFor(() =>
      expect(state.importNowledge).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { botId: scout.id, path: "/srv/mem.json" },
      }),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });
});
