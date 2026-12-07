import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { BotId, EnvironmentId, ProjectId, ThreadId, type Bot } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const mockState = vi.hoisted(() => ({
  bot: null as Bot | null,
  threads: [] as Array<EnvironmentThreadShell>,
}));

vi.mock(import("../../state/bots"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadBot: () => mockState.bot,
  useBotDispatchedThreads: () => mockState.threads,
}));

import { render } from "../../../test/render";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { BotThreadsPanel } from "./BotThreadsPanel";

const ENV_ID = EnvironmentId.make("environment");
const MAIN_THREAD_ID = ThreadId.make("main-thread");
const THREAD_REF = scopeThreadRef(ENV_ID, MAIN_THREAD_ID);
const BOT_ID = BotId.make("00000000-0000-4000-8000-000000000042");

function makeBot(): Bot {
  return {
    id: BOT_ID,
    displayName: "Lumi",
    avatar: { kind: "emoji", emoji: "🔵", color: "#3b82f6" },
    persona: "",
    rules: "",
    modelChain: [],
    primary: true,
    private: false,
    workStyle: "threads",
    mainThreadId: MAIN_THREAD_ID,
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

function makeDispatchedThread(
  id: string,
  title: string,
  running: boolean,
  tag = `bot-dispatched:${BOT_ID}`,
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    title,
    providerInstanceId: "codex" as never,
    modelSelection: { provider: "codex", instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "auto",
    interactionMode: "default",
    branch: "feat/test",
    worktreePath: null,
    lineage: {},
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: null,
    runtime: running ? ({ status: "running", activeRunId: "run-1" } as never) : null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    autoSettleDisabledAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
    source: { tags: [tag] } as never,
  } as unknown as EnvironmentThreadShell;
}

describe("BotThreadsPanel", () => {
  it("groups running and completed dispatched threads and opens a thread beside", async () => {
    mockState.bot = makeBot();
    mockState.threads = [
      makeDispatchedThread("worker-1", "Refactor inspector", true, `bot-dispatched:${BOT_ID}`),
      makeDispatchedThread("worker-2", "Fix typo", false, `bot:${BOT_ID}`),
    ];
    useRightPanelStore.getState().removeThread(THREAD_REF);

    await using screen = await render(
      <BotThreadsPanel threadRef={THREAD_REF} environmentId={ENV_ID} />,
    );

    await expect.element(screen.getByTestId("bot-threads-running-group")).toBeVisible();
    await expect.element(screen.getByTestId("bot-threads-completed-group")).toBeVisible();
    await expect.element(screen.getByTestId("bot-thread-row:worker-1")).toBeVisible();

    await screen.getByRole("button", { name: "Open Refactor inspector beside" }).click();
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, THREAD_REF),
    ).toMatchObject({ kind: "thread", threadId: ThreadId.make("worker-1") });
  });
});
