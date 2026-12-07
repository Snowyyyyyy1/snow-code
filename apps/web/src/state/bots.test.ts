import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  botDispatchedTag,
  BotId,
  botThreadTag,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const registry = vi.hoisted(() => ({ current: null as AtomRegistry.AtomRegistry | null }));
const shells = vi.hoisted(() => new Map<string, EnvironmentThreadShell>());

vi.mock("@effect/atom-react", () => ({
  useAtomValue: <A>(atom: Atom.Atom<A>) => registry.current!.get(atom),
}));
vi.mock("./entities", () => ({ useThreadShell: () => null }));
vi.mock("./query", () => ({ useEnvironmentQuery: () => ({ data: undefined }) }));
vi.mock("./server", () => ({ serverEnvironment: { botsLive: vi.fn() } }));
vi.mock("./threads", () => ({
  environmentThreadShells: {
    threadRefsAtom: Atom.make(() =>
      [...shells.values()].map((shell) => scopeThreadRef(shell.environmentId, shell.id)),
    ),
    quietThreadShellAtom: Atom.family((ref: { environmentId: EnvironmentId; threadId: ThreadId }) =>
      Atom.make(() => shells.get(threadKey(ref)) ?? null),
    ),
  },
  environmentThreadDetails: {
    quietVisibleTurnItemsAtom: Atom.family(() => Atom.make(() => [])),
  },
}));

import {
  botActivityIn,
  useBotActivities,
  useBotDispatchedThreads,
  useThreadBotActivity,
} from "./bots";

const ENV_ID = EnvironmentId.make("env-1");
const BOT_ID = BotId.make("00000000-0000-4000-8000-000000000042");
const MAIN_ID = ThreadId.make("thread-main");

function makeShell(input: {
  readonly id: string;
  readonly tags: ReadonlyArray<string>;
  readonly running?: boolean;
  readonly updatedAt: string;
}): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    id: ThreadId.make(input.id),
    title: input.id,
    runtime: input.running
      ? {
          status: "running",
          activeRunId: "run-1",
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: null,
          lastError: null,
          updatedAt: input.updatedAt,
        }
      : null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    archivedAt: null,
    deletedAt: null,
    updatedAt: input.updatedAt,
    source: { tags: [...input.tags] },
  } as unknown as EnvironmentThreadShell;
}

describe("web bot state selectors", () => {
  afterEach(() => {
    shells.clear();
    registry.current?.dispose();
    registry.current = null;
  });

  it("tracks dispatched threads in bot activity and threads panel while keeping open-thread activity idle", () => {
    registry.current = AtomRegistry.make();
    const main = makeShell({
      id: MAIN_ID,
      tags: [botThreadTag(BOT_ID)],
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    const dispatched = makeShell({
      id: "thread-dispatched",
      tags: [botDispatchedTag(BOT_ID)],
      running: true,
      updatedAt: "2026-12-01T00:02:00.000Z",
    });
    const legacy = makeShell({
      id: "thread-legacy",
      tags: [botThreadTag(BOT_ID)],
      updatedAt: "2026-12-01T00:01:00.000Z",
    });
    for (const shell of [main, dispatched, legacy]) {
      shells.set(threadKey(scopeThreadRef(ENV_ID, shell.id)), shell);
    }

    const activities = useBotActivities();
    expect(botActivityIn(activities, ENV_ID, BOT_ID)).toBe("thinking");
    expect(useBotDispatchedThreads(ENV_ID, BOT_ID, MAIN_ID).map((thread) => thread.id)).toEqual([
      ThreadId.make("thread-dispatched"),
      ThreadId.make("thread-legacy"),
    ]);
    expect(useThreadBotActivity(scopeThreadRef(ENV_ID, dispatched.id))).toBe("idle");
    expect(useThreadBotActivity(scopeThreadRef(ENV_ID, main.id))).toBe("idle");
  });
});
