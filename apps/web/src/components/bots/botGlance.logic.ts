import {
  resolveDispatchedThreadLiveStatus,
  type DispatchedThreadLiveStatus,
} from "@t3tools/client-runtime/bots";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { threadPullRequestsOf } from "@t3tools/client-runtime/thread-pull-requests";
import {
  botOwnerIdFromThreadTags,
  type BotId,
  type EnvironmentId,
  type ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";

export interface BotGlanceThreadEntry {
  readonly shell: EnvironmentThreadShell;
  readonly status: DispatchedThreadLiveStatus;
  readonly unread: boolean;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
}

export interface BotGlancePullRequestEntry {
  readonly link: ThreadPullRequestLink;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
}

export interface BotGlanceSnapshot {
  readonly threads: ReadonlyArray<BotGlanceThreadEntry>;
  readonly runningCount: number;
  readonly attentionCount: number;
  readonly failedCount: number;
  readonly unreadCount: number;
  readonly pullRequests: ReadonlyArray<BotGlancePullRequestEntry>;
  readonly recentOutputs: ReadonlyArray<BotGlanceThreadEntry>;
}

function statusPriority(entry: BotGlanceThreadEntry): number {
  if (entry.status === "needs_attention") return 0;
  if (entry.status === "failed") return 1;
  if (entry.status === "running") return 2;
  if (entry.unread) return 3;
  return 4;
}

function pullRequestStatePriority(link: ThreadPullRequestLink): number {
  const state = link.snapshot?.state;
  if (state === "open" || state === undefined) return 0;
  if (state === "merged") return 1;
  return 2;
}

export function deriveBotGlanceSnapshot(input: {
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly mainThreadId: ThreadId | null;
}): BotGlanceSnapshot {
  const threads: Array<BotGlanceThreadEntry> = [];
  for (const shell of input.shells) {
    if (
      shell.environmentId !== input.environmentId ||
      shell.id === input.mainThreadId ||
      shell.archivedAt !== null ||
      botOwnerIdFromThreadTags(shell.source.tags) !== input.botId
    ) {
      continue;
    }
    threads.push({
      shell,
      status: resolveDispatchedThreadLiveStatus(shell),
      unread: hasUnseenCompletion(shell),
      pullRequests: threadPullRequestsOf(shell),
    });
  }

  threads.sort(
    (left, right) =>
      statusPriority(left) - statusPriority(right) ||
      right.shell.updatedAt.localeCompare(left.shell.updatedAt),
  );

  let runningCount = 0;
  let attentionCount = 0;
  let failedCount = 0;
  let unreadCount = 0;
  const pullRequestsByKey = new Map<string, BotGlancePullRequestEntry>();

  for (const entry of threads) {
    if (entry.status === "running") runningCount += 1;
    else if (entry.status === "needs_attention") attentionCount += 1;
    else if (entry.status === "failed") failedCount += 1;
    if (entry.unread) unreadCount += 1;
    for (const link of entry.pullRequests) {
      if (!pullRequestsByKey.has(link.url)) {
        pullRequestsByKey.set(link.url, {
          link,
          threadId: entry.shell.id,
          threadTitle: entry.shell.title,
        });
      }
    }
  }

  const pullRequests = [...pullRequestsByKey.values()].sort(
    (left, right) =>
      pullRequestStatePriority(left.link) - pullRequestStatePriority(right.link) ||
      (right.link.snapshot?.updatedAt ?? "").localeCompare(left.link.snapshot?.updatedAt ?? ""),
  );

  const recentOutputs = threads
    .filter((entry) => entry.shell.latestRun?.status === "completed")
    .sort((left, right) =>
      (right.shell.latestRun?.completedAt ?? right.shell.updatedAt).localeCompare(
        left.shell.latestRun?.completedAt ?? left.shell.updatedAt,
      ),
    );

  return {
    threads,
    runningCount,
    attentionCount,
    failedCount,
    unreadCount,
    pullRequests,
    recentOutputs,
  };
}
