import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  BotId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type Bot,
  type BotMemoryEntry,
  type ScheduledTask,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const mockState = vi.hoisted(() => ({
  bot: null as Bot | null,
  memories: [] as Array<BotMemoryEntry>,
  tasks: [] as Array<ScheduledTask>,
  updateBotCalls: [] as Array<unknown>,
  deleteMemoryCalls: [] as Array<unknown>,
  runTaskNowCalls: [] as Array<unknown>,
}));

vi.mock(import("../../state/bots"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadBot: () => mockState.bot,
  useThreadBotActivity: () => "idle" as const,
  useBotDispatchedThreads: () => [],
}));

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: ((atom: unknown) => {
    const label = String((atom as { label?: string } | null)?.label ?? "");
    if (label.includes("memories")) {
      return { data: { entries: mockState.memories }, error: null, refresh: vi.fn() };
    }
    if (label.includes("scheduled-tasks")) {
      return { data: { tasks: mockState.tasks }, error: null, refresh: vi.fn() };
    }
    return { data: undefined, error: null, refresh: vi.fn() };
  }) as never,
}));

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { label?: string }) => async (payload: { input: unknown }) => {
    const label = command?.label ?? "";
    if (label.includes("bots:update")) mockState.updateBotCalls.push(payload.input);
    if (label.includes("memory-delete")) mockState.deleteMemoryCalls.push(payload.input);
    if (label.includes("run-now")) mockState.runTaskNowCalls.push(payload.input);
    return { _tag: "Success", value: {} };
  }) as never,
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (atom: unknown) => {
    const label = String((atom as { label?: string } | null)?.label ?? "");
    if (label.includes("providers")) return [];
    return true;
  },
}));

import { render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { BotInspectorPanel } from "./BotInspectorPanel";

const ENV_ID = EnvironmentId.make("environment");
const THREAD_ID = ThreadId.make("main-thread");
const THREAD_REF = scopeThreadRef(ENV_ID, THREAD_ID);
const BOT_ID = BotId.make("00000000-0000-4000-8000-000000000042");

function makeBot(): Bot {
  return {
    id: BOT_ID,
    displayName: "Lumi",
    avatar: { kind: "emoji", emoji: "🔵", color: "#3b82f6" },
    persona: "Concise assistant.",
    rules: "Be direct.",
    modelChain: [],
    primary: true,
    private: false,
    workStyle: "threads",
    mainThreadId: THREAD_ID,
    capabilities: {
      skills: "inherit",
      mcp: "inherit",
      tools: "inherit",
      skillAllow: [],
      mcpAllow: [],
      toolAllow: [],
    },
    toolPermissions: { Bash: "ask" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeTask(): ScheduledTask {
  return {
    id: ScheduledTaskId.make("task-1"),
    title: "Morning brief",
    prompt: "Summarize updates",
    enabled: true,
    schedule: { type: "fixed_time", timeOfDay: "08:00" },
    projectId: ProjectId.make("project-1"),
    threadId: null,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "auto",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
    botId: BOT_ID,
  };
}

describe("BotInspectorPanel", () => {
  it("shows grouped overview counts and drills into memories with search and undo delete", async () => {
    mockState.bot = makeBot();
    mockState.memories = [
      {
        type: "user",
        slug: "pinned-note",
        name: "Call me Snowyy",
        description: "Preferred name",
        body: "Always use Snowyy.",
        pinned: true,
      },
      {
        type: "project",
        slug: "repo-note",
        name: "Snow Code",
        description: "Main repository",
        body: "Fast checks before push.",
      },
    ];
    mockState.tasks = [makeTask()];
    mockState.deleteMemoryCalls = [];
    useRightPanelStore.getState().openBotInspector(THREAD_REF, "overview");

    await using screen = await render(
      <BotInspectorPanel threadRef={THREAD_REF} environmentId={ENV_ID} section="overview" />,
    );

    await expect.element(screen.getByTestId("bot-inspector-overview")).toBeVisible();
    await expect
      .element(screen.getByTestId("bot-inspector-row-memories").getByText("2", { exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByTestId("bot-inspector-row-routines").getByText("1", { exact: true }))
      .toBeVisible();

    await screen.rerender(
      <BotInspectorPanel threadRef={THREAD_REF} environmentId={ENV_ID} section="memories" />,
    );
    await expect.element(screen.getByTestId("bot-memories-pinned-group")).toBeVisible();
    await expect.element(screen.getByTestId("bot-memories-searchable-group")).toBeVisible();

    await screen.getByRole("textbox", { name: "Search memories" }).fill("Snowyy");
    await expect.element(screen.getByTestId("bot-memory-row:user/pinned-note")).toBeVisible();
    await expect
      .element(screen.getByTestId("bot-memory-row:project/repo-note"))
      .not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Delete memory" }).click();
    await expect
      .element(screen.getByTestId("bot-memory-row:user/pinned-note"))
      .not.toBeInTheDocument();
    expect(mockState.deleteMemoryCalls).toHaveLength(0);
  });

  it("renders capabilities and routines subpages", async () => {
    mockState.bot = makeBot();
    mockState.tasks = [makeTask()];
    mockState.runTaskNowCalls = [];

    await using screen = await render(
      <BotInspectorPanel threadRef={THREAD_REF} environmentId={ENV_ID} section="capabilities" />,
    );
    await expect.element(screen.getByTestId("bot-tool-rule:Bash")).toBeVisible();

    await screen.rerender(
      <BotInspectorPanel threadRef={THREAD_REF} environmentId={ENV_ID} section="routines" />,
    );
    await expect.element(screen.getByTestId("bot-routine-row:task-1")).toBeVisible();
    await screen.getByRole("button", { name: "Run Morning brief now" }).click();
    expect(mockState.runTaskNowCalls).toEqual([{ id: ScheduledTaskId.make("task-1") }]);
  });
});
