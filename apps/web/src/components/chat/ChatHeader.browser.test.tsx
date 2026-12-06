import { BotId, EnvironmentId, ProjectId, ThreadId, type Bot } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const persisted = vi.hoisted(() => ({ title: "" }));
const openMenu = vi.hoisted(() => vi.fn());
const activeBotState = vi.hoisted(() => ({ bot: null as Bot | null }));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/bots"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadBot: () => activeBotState.bot,
  useThreadBotActivity: () => "idle" as const,
  useBotDispatchedThreads: () => [],
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: () => ({ openMenu, closeMenu: () => {}, readMenu: () => null }),
}));

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { render } from "../../../test/render";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { ChatHeader } from "./ChatHeader";

function makeBot(mainThreadId: ThreadId | null): Bot {
  return {
    id: BotId.make("00000000-0000-4000-8000-000000000042"),
    displayName: "Lumi",
    avatar: { kind: "emoji", emoji: "🔵", color: "#3b82f6" },
    persona: "Helpful assistant.",
    rules: "",
    modelChain: [],
    primary: true,
    private: false,
    workStyle: "threads",
    mainThreadId,
    capabilities: {
      skills: "inherit",
      mcp: "inherit",
      tools: "inherit",
      skillAllow: [],
      mcpAllow: [],
      toolAllow: [],
    },
    toolPermissions: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

const SCRATCH_PROJECT: EnvironmentProject = {
  environmentId: EnvironmentId.make("environment"),
  id: ProjectId.make("scratch-project"),
  title: "No project",
  workspaceRoot: "/tmp/scratch",
  isScratch: true,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function header(title: string, activeProject: EnvironmentProject | null = null) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={activeProject}
        parentThreadLink={null}
        onOpenThread={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    activeBotState.bot = null;
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    openMenu.mockClear();
    const outside = screen.getByText("Outside rename");
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await outside.click();

    await expect.element(input).not.toBeInTheDocument();
    await expect
      .element(
        finish === "Enter"
          ? screen.getByRole("button", { name: "Thread actions for Fix login redirect" })
          : outside,
      )
      .toHaveFocus();
    expect(openMenu).not.toHaveBeenCalled();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Thread actions for Another concurrent title" }))
      .toHaveFocus();
    expect(persisted.title).toBe("My edited title");
  },
);

it("renders an IM-style header on a bot main thread and toggles inspector & threads panes", async () => {
  const threadRef = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("thread"));
  useRightPanelStore.getState().removeThread(threadRef);
  activeBotState.bot = makeBot(ThreadId.make("thread"));
  await using screen = await render(header("Lumi", SCRATCH_PROJECT));

  await expect.element(screen.getByTestId("bot-main-thread-header")).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Lumi" })).toBeVisible();
  await expect
    .element(screen.getByRole("navigation", { name: "Thread breadcrumb" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "New thread in No project" }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Bot inspector for Lumi" }).click();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef)?.kind,
  ).toBe("bot-inspector");

  await screen.getByTestId("bot-header-threads-button").click();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef)?.kind,
  ).toBe("bot-threads");
});

it("keeps the project breadcrumb and bot badge on a bot's non-main thread", async () => {
  activeBotState.bot = makeBot(ThreadId.make("other-main-thread"));
  await using screen = await render(header("Fix login", SCRATCH_PROJECT));

  await expect.element(screen.getByTestId("bot-main-thread-header")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("navigation", { name: "Thread breadcrumb" })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "New thread in No project" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Thread actions for Fix login" }))
    .toBeVisible();
  await expect.element(screen.getByText("Lumi")).toBeVisible();
});
