import {
  botDispatchedTag,
  BotId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type Bot,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  shells: [] as ReadonlyArray<EnvironmentThreadShell>,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShells: () => state.shells,
  useQuietThreadShell: (ref: { readonly threadId: ThreadId } | null) =>
    ref === null ? null : (state.shells.find((shell) => shell.id === ref.threadId) ?? null),
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: (() => ({
    environmentId: EnvironmentId.make("env:studio"),
    label: "Mac Studio",
  })) as never,
  useEnvironmentMachines: () =>
    new Map([[EnvironmentId.make("env:studio"), "mac-studio" as const]]),
}));

import "~/index.css";
import { render } from "../../../test/render";
import { BotStartedTaskRow } from "../chat/TimelineAssistantRows";
import { BotGlancePopover } from "./BotGlancePopover";

const ENV_ID = EnvironmentId.make("env:studio");
const BOT_ID = BotId.make("00000000-0000-4000-8000-000000000077");
const MAIN_THREAD_ID = ThreadId.make("thread:main");
const CHILD_THREAD_ID = ThreadId.make("thread:child-review");

const BOT: Bot = {
  id: BOT_ID,
  displayName: "Lumi",
  avatar: { kind: "emoji", emoji: "🔵", color: "#3b82f6" },
  persona: "Helpful bot.",
  rules: "",
  modelChain: [],
  primary: true,
  private: false,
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
  createdAt: "2026-12-08T00:00:00.000Z",
  updatedAt: "2026-12-08T00:00:00.000Z",
};

it("opens BotGlancePopover with host, live dispatched threads, PRs, and jumps on click", async () => {
  state.shells = [
    {
      environmentId: ENV_ID,
      id: CHILD_THREAD_ID,
      projectId: ProjectId.make("project:1"),
      title: "Fix callback layout",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "feat/callback",
      worktreePath: null,
      lineage: {
        rootThreadId: CHILD_THREAD_ID,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      linkOrigin: null,
      delegatedFrom: null,
      handoff: null,
      workflowRun: null,
      activeProviderThreadId: null,
      latestRun: {
        runId: RunId.make("run:1"),
        status: "running",
        requestedAt: "2026-12-08T10:00:00.000Z",
        startedAt: "2026-12-08T10:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      runtime: {
        status: "running",
        activeRunId: RunId.make("run:1"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt: "2026-12-08T10:00:00.000Z",
      },
      latestUserMessageAt: null,
      hasPendingApprovals: true,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [],
      goal: null,
      itemCount: 1,
      visibleItemCount: 1,
      createdAt: "2026-12-08T10:00:00.000Z",
      updatedAt: "2026-12-08T10:01:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      unsettledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      pullRequests: [
        {
          provider: "github",
          url: "https://github.com/org/repo/pull/42",
          number: 42,
          owner: "org",
          repo: "repo",
          source: "agent",
          updatedAt: "2026-12-08T10:01:00.000Z",
          snapshot: {
            state: "open",
            title: "Upgrade bot callback UI",
            isDraft: false,
            updatedAt: "2026-12-08T10:01:00.000Z",
          },
        },
      ],
      lastVisitedAt: "2026-12-08T09:00:00.000Z",
      source: { id: CHILD_THREAD_ID, tags: [botDispatchedTag(BOT_ID)] },
    } as unknown as EnvironmentThreadShell,
  ];
  const onOpenThread = vi.fn();
  await using _screen = await render(
    <BotGlancePopover
      bot={BOT}
      threadRef={scopeThreadRef(ENV_ID, MAIN_THREAD_ID)}
      onOpenThread={onOpenThread}
    />,
  );

  await expect.element(page.getByTestId("bot-glance-indicator")).toBeVisible();
  await page.getByTestId("bot-glance-trigger").click();
  await expect.element(page.getByTestId("bot-glance-popover")).toBeVisible();
  await expect.element(page.getByText("Running on Mac Studio")).toBeVisible();
  await expect.element(page.getByText("Fix callback layout")).toBeVisible();
  await expect.element(page.getByText("Upgrade bot callback UI")).toBeVisible();

  await page.getByTestId("bot-glance-thread-row").click();
  expect(onOpenThread).toHaveBeenCalledWith(CHILD_THREAD_ID);
});

it("renders BotStartedTaskRow live statuses with dots only for needs_attention and failed", async () => {
  const runningId = ThreadId.make("thread:running");
  const waitingId = ThreadId.make("thread:waiting");
  const failedId = ThreadId.make("thread:failed");
  const baseShell = {
    environmentId: ENV_ID,
    projectId: ProjectId.make("project:1"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    pullRequests: [],
  };
  state.shells = [
    {
      ...baseShell,
      id: runningId,
      title: "Build pipeline",
      lineage: { rootThreadId: runningId, parentThreadId: null, relationshipToParent: null },
      runtime: {
        status: "running",
        activeRunId: RunId.make("run:r"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt: "2026-12-08T10:00:00.000Z",
      },
      source: { id: runningId, tags: [] },
    },
    {
      ...baseShell,
      id: waitingId,
      title: "Confirm deploy",
      lineage: { rootThreadId: waitingId, parentThreadId: null, relationshipToParent: null },
      hasPendingApprovals: true,
      runtime: null,
      source: { id: waitingId, tags: [] },
    },
    {
      ...baseShell,
      id: failedId,
      title: "Lint check",
      lineage: { rootThreadId: failedId, parentThreadId: null, relationshipToParent: null },
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: "exit 1",
        updatedAt: "2026-12-08T10:00:00.000Z",
      },
      source: { id: failedId, tags: [] },
    },
  ] as unknown as ReadonlyArray<EnvironmentThreadShell>;

  const onOpenThread = vi.fn();
  await using screen = await render(
    <div>
      <BotStartedTaskRow
        environmentId={ENV_ID}
        targetThreadId={runningId}
        fallbackTitle="Build"
        onOpenThread={onOpenThread}
      />
      <BotStartedTaskRow
        environmentId={ENV_ID}
        targetThreadId={waitingId}
        fallbackTitle="Deploy"
        onOpenThread={onOpenThread}
      />
      <BotStartedTaskRow
        environmentId={ENV_ID}
        targetThreadId={failedId}
        fallbackTitle="Lint"
        onOpenThread={onOpenThread}
      />
    </div>,
  );

  expect(
    screen.container.querySelector(
      '[data-dispatched-thread-status="running"] [data-dispatched-status-dot]',
    ),
  ).toBeNull();
  expect(
    screen.container.querySelector(
      '[data-dispatched-thread-status="needs_attention"] [data-dispatched-status-dot]',
    ),
  ).not.toBeNull();
  expect(
    screen.container.querySelector(
      '[data-dispatched-thread-status="failed"] [data-dispatched-status-dot]',
    ),
  ).not.toBeNull();

  await page.getByRole("button", { name: "Open Confirm deploy" }).click();
  expect(onOpenThread).toHaveBeenCalledWith(waitingId, ENV_ID);
});
