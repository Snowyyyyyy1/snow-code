import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import {
  BOT_AVATAR_IMAGE_MAX_BYTES,
  type Bot,
  BotId,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { BotsSettings } from "./BotsSettings";

const environmentId = EnvironmentId.make("laptop");
const scoutMainThreadId = ThreadId.make("thread-scout-main");

const scout: Bot = {
  id: BotId.make("00000000-0000-4000-8000-000000000001"),
  displayName: "Scout",
  avatar: { kind: "emoji", emoji: "🦉", color: "#6366f1" },
  persona: "Curious.",
  rules: "",
  modelChain: [],
  primary: false,
  private: false,
  mainThreadId: scoutMainThreadId,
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
  tokenSet: false,
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  getTelegramToken: vi.fn(),
  setTelegramToken: vi.fn(),
  createGroup: vi.fn(),
  importNowledge: vi.fn(),
  upload: vi.fn(),
}));

function setup() {
  state.bots = [scout];
  state.tokenSet = false;
  state.create.mockReset();
  state.update.mockReset().mockReturnValue(Effect.succeed({ bot: scout }));
  state.remove.mockReset().mockReturnValue(Effect.succeed({ id: scout.id }));
  state.getTelegramToken
    .mockReset()
    .mockImplementation(() => Effect.succeed({ id: scout.id, tokenSet: state.tokenSet }));
  state.setTelegramToken
    .mockReset()
    .mockReturnValue(Effect.succeed({ id: scout.id, tokenSet: true }));
  state.createGroup.mockReset();
  state.importNowledge.mockReset();
  state.upload.mockReset().mockResolvedValue({ attachmentId: "pending-1" });
}

const BOTS = { query: "bots" };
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
      botGroups: (() => GROUPS) as never,
      providersValueAtom: (() => providers) as never,
      createBot: command(actual.serverEnvironment.createBot, state.create) as never,
      updateBot: command(actual.serverEnvironment.updateBot, state.update) as never,
      deleteBot: command(actual.serverEnvironment.deleteBot, state.remove) as never,
      getBotTelegramToken: command(
        actual.serverEnvironment.getBotTelegramToken,
        state.getTelegramToken,
      ) as never,
      setBotTelegramToken: command(
        actual.serverEnvironment.setBotTelegramToken,
        state.setTelegramToken,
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
    data: request === BOTS ? { bots: state.bots } : request === GROUPS ? { groups: [] } : null,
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
  it("creates a bot with optional role and opens its chat inspector", async () => {
    setup();
    const owlMainId = ThreadId.make("thread-owl-main");
    const owl: Bot = {
      ...scout,
      id: BotId.make("00000000-0000-4000-8000-000000000002"),
      mainThreadId: owlMainId,
    };
    state.create.mockImplementation((_registry, { input }) => {
      const created = {
        ...owl,
        displayName: input.displayName,
        persona: input.persona ?? "",
      };
      state.bots = [...state.bots, created];
      return Effect.succeed({ bot: created });
    });
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "New bot" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Owl");
    await userEvent.fill(
      page.getByRole("textbox", { name: "Short role (optional)" }),
      "Night owl.",
    );
    await userEvent.click(page.getByRole("button", { name: "Create bot" }));
    await vi.waitFor(() =>
      expect(state.create).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: {
          displayName: "Owl",
          avatar: { kind: "emoji", emoji: "🤖", color: "#6366f1" },
          persona: "Night owl.",
        },
      }),
    );
    expect(
      selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        scopeThreadRef(environmentId, owlMainId),
      ),
    ).toEqual({ id: "bot-inspector", kind: "bot-inspector", section: "identity" });
  });

  it("opens a bot's inspector from the list without rendering a standalone size block", async () => {
    setup();
    const scoutRef = scopeThreadRef(environmentId, scoutMainThreadId);
    useRightPanelStore.getState().removeThread(scoutRef);
    await using screen = await render(<BotsSettings />);
    await expect.element(screen.getByTestId("bot-size-preview")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Open inspector" }));
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, scoutRef),
    ).toEqual({ id: "bot-inspector", kind: "bot-inspector", section: "overview" });
  });

  it("refuses an oversized picture in the create dialog", async () => {
    setup();
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "New bot" }));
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
  });

  it("configures a bot's Telegram channel and token", async () => {
    setup();
    await using screen = await render(<BotsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Actions for Scout" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Telegram channel" }));
    await userEvent.click(page.getByRole("switch", { name: "Enable Telegram relay" }));
    await userEvent.fill(
      page.getByRole("textbox", { name: "Allowed owner user IDs" }),
      "12345, 67890",
    );
    await userEvent.fill(page.getByLabelText("Bot token"), "123456:ABC-DEF");
    await userEvent.click(page.getByRole("button", { name: "Save channel" }));
    await vi.waitFor(() => {
      expect(state.setTelegramToken).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: scout.id, token: "123456:ABC-DEF" },
      });
      expect(state.update).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: {
          id: scout.id,
          channels: {
            telegram: {
              enabled: true,
              ownerUserIds: [12345, 67890],
            },
          },
        },
      });
    });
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
    await userEvent.click(page.getByRole("button", { name: "Import" }));
    await vi.waitFor(() =>
      expect(state.importNowledge).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { botId: scout.id, path: "/srv/mem.json" },
      }),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });
});
