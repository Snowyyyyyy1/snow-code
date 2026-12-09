import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  botDispatchedTag,
  BotId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveBotGlanceSnapshot } from "./botGlance.logic";

const ENV_ID = EnvironmentId.make("env:mac");
const BOT_ID = BotId.make("00000000-0000-4000-8000-000000000042");
const MAIN_THREAD_ID = ThreadId.make("thread:bot-main");

function makeShell(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    id: ThreadId.make(id),
    projectId: ProjectId.make("project:1"),
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    handoff: null,
    workflowRun: null,
    activeProviderThreadId: null,
    latestRun: null,
    runtime: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: "2026-12-08T09:00:00.000Z",
    updatedAt: "2026-12-08T09:00:00.000Z",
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
    lastVisitedAt: "2026-12-08T08:00:00.000Z",
    source: {
      id: ThreadId.make(id),
      tags: [botDispatchedTag(BOT_ID)],
    },
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

describe("deriveBotGlanceSnapshot", () => {
  it("prioritizes attention, failed, running, and unread threads and collects linked PRs", () => {
    const main = makeShell(MAIN_THREAD_ID, { title: "Main chat" });
    const archived = makeShell("thread:archived", { archivedAt: "2026-12-08T09:30:00.000Z" });
    const idle = makeShell("thread:idle", {
      title: "Idle finished",
      updatedAt: "2026-12-08T10:00:00.000Z",
      lastVisitedAt: "2026-12-08T10:05:00.000Z",
      latestRun: {
        runId: RunId.make("run:idle"),
        status: "completed",
        requestedAt: "2026-12-08T09:50:00.000Z",
        startedAt: "2026-12-08T09:50:00.000Z",
        completedAt: "2026-12-08T10:00:00.000Z",
        assistantMessageId: null,
      },
      pullRequests: [
        {
          provider: "github",
          url: "https://github.com/org/repo/pull/10",
          number: 10,
          owner: "org",
          repo: "repo",
          source: "agent",
          updatedAt: "2026-12-08T10:00:00.000Z",
          snapshot: {
            state: "merged",
            title: "Merged PR",
            isDraft: false,
            updatedAt: "2026-12-08T10:00:00.000Z",
          },
        } as never,
      ],
    });
    const running = makeShell("thread:running", {
      title: "Running worker",
      updatedAt: "2026-12-08T10:01:00.000Z",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run:running"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt: "2026-12-08T10:01:00.000Z",
      },
      pullRequests: [
        {
          provider: "github",
          url: "https://github.com/org/repo/pull/12",
          number: 12,
          owner: "org",
          repo: "repo",
          source: "agent",
          updatedAt: "2026-12-08T10:01:00.000Z",
          snapshot: {
            state: "open",
            title: "Open PR",
            isDraft: false,
            updatedAt: "2026-12-08T10:01:00.000Z",
          },
        } as never,
      ],
    });
    const attention = makeShell("thread:attention", {
      title: "Needs approval",
      hasPendingApprovals: true,
      updatedAt: "2026-12-08T09:55:00.000Z",
    });
    const failed = makeShell("thread:failed", {
      title: "Failed job",
      updatedAt: "2026-12-08T09:56:00.000Z",
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: "crash",
        updatedAt: "2026-12-08T09:56:00.000Z",
      },
    });

    const snapshot = deriveBotGlanceSnapshot({
      shells: [main, archived, idle, running, attention, failed],
      environmentId: ENV_ID,
      botId: BOT_ID,
      mainThreadId: MAIN_THREAD_ID,
    });

    expect(snapshot.threads.map((entry) => entry.shell.id)).toEqual([
      attention.id,
      failed.id,
      running.id,
      idle.id,
    ]);
    expect(snapshot.attentionCount).toBe(1);
    expect(snapshot.failedCount).toBe(1);
    expect(snapshot.runningCount).toBe(1);
    expect(snapshot.pullRequests.map((entry) => entry.link.number)).toEqual([12, 10]);
    expect(snapshot.recentOutputs.map((entry) => entry.shell.id)).toEqual([idle.id]);
  });
});
