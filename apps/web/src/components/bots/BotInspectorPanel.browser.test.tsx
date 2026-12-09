import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  BotId,
  botMemoryReviewTaskId,
  botMemoryTidyTaskId,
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
  setTaskEnabledCalls: [] as Array<unknown>,
}));

vi.mock(import("../../state/bots"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadBot: () => mockState.bot,
  useThreadBotActivity: () => "idle" as const,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: [],
    presentationById: new Map(),
  }),
  useEnvironmentMachines: () => new Map(),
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
    if (label.includes("set-enabled")) mockState.setTaskEnabledCalls.push(payload.input);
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

import "~/index.css";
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

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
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
    ...overrides,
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
    mockState.tasks = [
      makeTask(),
      makeTask({
        id: ScheduledTaskId.make(botMemoryReviewTaskId(BOT_ID)),
        title: "Memory review",
      }),
      makeTask({
        id: ScheduledTaskId.make(botMemoryTidyTaskId(BOT_ID)),
        title: "Weekly memory tidy",
      }),
    ];
    mockState.deleteMemoryCalls = [];
    mockState.runTaskNowCalls = [];
    mockState.setTaskEnabledCalls = [];
    useRightPanelStore.getState().openBotInspector(THREAD_REF, "overview");

    await using screen = await render(
      <BotInspectorPanel threadRef={THREAD_REF} environmentId={ENV_ID} section="overview" />,
    );

    await expect.element(screen.getByTestId("bot-inspector-overview")).toBeVisible();
    await expect.element(screen.getByTestId("bot-inspector-footprint")).toBeVisible();
    await expect
      .element(screen.getByTestId("bot-inspector-row-memories").getByText("2", { exact: true }))
      .toBeVisible();
    // System memory review and tidy tasks are hidden from the routines count.
    await expect
      .element(screen.getByTestId("bot-inspector-row-routines").getByText("1", { exact: true }))
      .toBeVisible();

    await screen.rerender(
      <BotInspectorPanel threadRef={THREAD_REF} environmentId={ENV_ID} section="memories" />,
    );
    await expect.element(screen.getByTestId("bot-memory-index-size")).toBeVisible();
    await expect.element(screen.getByTestId("bot-memory-auto-organize")).toBeVisible();
    await screen.getByRole("button", { name: "Tidy now" }).click();
    expect(mockState.runTaskNowCalls).toEqual([
      { id: ScheduledTaskId.make(botMemoryTidyTaskId(BOT_ID)) },
    ]);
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

  it("renders capabilities and routines subpages while hiding memory maintenance tasks", async () => {
    mockState.bot = makeBot();
    mockState.tasks = [
      makeTask(),
      makeTask({
        id: ScheduledTaskId.make(botMemoryReviewTaskId(BOT_ID)),
        title: "Memory review",
      }),
      makeTask({
        id: ScheduledTaskId.make(botMemoryTidyTaskId(BOT_ID)),
        title: "Weekly memory tidy",
      }),
    ];
    mockState.runTaskNowCalls = [];

    await using screen = await render(
      <BotInspectorPanel threadRef={THREAD_REF} environmentId={ENV_ID} section="capabilities" />,
    );
    await expect.element(screen.getByTestId("bot-tool-rule:Bash")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Skills" }).element().textContent?.trim()).toBe(
      "Inherit",
    );
    expect(
      screen.getByRole("combobox", { name: "Permission for Bash" }).element().textContent?.trim(),
    ).toBe("Ask");

    await screen.rerender(
      <BotInspectorPanel threadRef={THREAD_REF} environmentId={ENV_ID} section="routines" />,
    );
    await expect.element(screen.getByTestId("bot-routine-row:task-1")).toBeVisible();
    await expect
      .element(screen.getByTestId(`bot-routine-row:${botMemoryReviewTaskId(BOT_ID)}`))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId(`bot-routine-row:${botMemoryTidyTaskId(BOT_ID)}`))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Run Morning brief now" }).click();
    expect(mockState.runTaskNowCalls).toEqual([{ id: ScheduledTaskId.make("task-1") }]);
  });

  it("keeps capability and memory selects inside narrow sidebars with localized labels", async () => {
    mockState.bot = makeBot();
    mockState.memories = [];

    const container = document.createElement("div");
    container.style.width = "320px";
    container.style.height = "640px";

    await using screen = await render(
      <BotInspectorPanel threadRef={THREAD_REF} environmentId={ENV_ID} section="capabilities" />,
      { container, locale: "zh" },
    );

    const capabilitiesRoot = screen.getByTestId("bot-inspector-capabilities").element();
    const rootRect = capabilitiesRoot.getBoundingClientRect();

    const skillsTrigger = screen.getByRole("combobox", { name: "技能" }).element();
    const mcpTrigger = screen.getByRole("combobox", { name: "MCP 服务器" }).element();
    const toolsTrigger = screen.getByRole("combobox", { name: "内置工具" }).element();
    const bashTrigger = screen.getByRole("combobox", { name: "Bash 的权限" }).element();
    const newRuleTrigger = screen.getByRole("combobox", { name: "新增工具权限" }).element();
    const removeBashButton = screen.getByRole("button", { name: "移除 Bash 的规则" }).element();
    const addRuleButton = screen.getByRole("button", { name: "添加工具规则" }).element();

    expect(skillsTrigger.textContent?.trim()).toBe("继承");
    expect(mcpTrigger.textContent?.trim()).toBe("继承");
    expect(toolsTrigger.textContent?.trim()).toBe("继承");
    expect(bashTrigger.textContent?.trim()).toBe("询问");
    expect(newRuleTrigger.textContent?.trim()).toBe("询问");

    for (const trigger of [skillsTrigger, mcpTrigger, toolsTrigger, bashTrigger, newRuleTrigger]) {
      const card = trigger.closest(".rounded-lg");
      expect(card).not.toBeNull();
      expect(trigger.getBoundingClientRect().right).toBeLessThanOrEqual(
        card!.getBoundingClientRect().right + 0.5,
      );
      expect(trigger.getBoundingClientRect().right).toBeLessThanOrEqual(rootRect.right + 0.5);
    }

    expect(bashTrigger.getBoundingClientRect().right).toBeLessThanOrEqual(
      removeBashButton.getBoundingClientRect().left + 0.5,
    );
    expect(newRuleTrigger.getBoundingClientRect().right).toBeLessThanOrEqual(
      addRuleButton.getBoundingClientRect().left + 0.5,
    );

    await screen.rerender(
      <BotInspectorPanel threadRef={THREAD_REF} environmentId={ENV_ID} section="memories" />,
    );
    await screen.getByRole("button", { name: "新建" }).click();

    const categoryTrigger = screen.getByRole("combobox", { name: "记忆分类" }).element();
    const titleInput = screen.getByRole("textbox", { name: "记忆标题" }).element();
    expect(categoryTrigger.textContent?.trim()).toBe("用户");
    expect(categoryTrigger.getBoundingClientRect().right).toBeLessThanOrEqual(
      titleInput.getBoundingClientRect().left + 0.5,
    );
  });
});
