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
vi.mock("./query", () => ({ useEnvironmentQuery: () => ({ data: undefined }) }));
vi.mock("./server", () => ({
  environmentServerConfigsAtom: Atom.make(() => new Map()),
  serverEnvironment: { botsLive: vi.fn() },
}));
vi.mock("./threads", () => ({
  environmentThreadShells: {
    threadShellsAtom: Atom.make(() => [...shells.values()]),
    threadShellAtom: Atom.family((ref: { environmentId: EnvironmentId; threadId: ThreadId }) =>
      Atom.make(() => shells.get(threadKey(ref)) ?? null),
    ),
  },
  environmentThreadDetails: {
    quietVisibleTurnItemsAtom: Atom.family(() => Atom.make(() => [])),
  },
}));

import { useBotActivity, useThreadBotStatus } from "./bots";

const ENV_ID = EnvironmentId.make("env-1");
const BOT_ID = BotId.make("00000000-0000-4000-8000-000000000042");

function makeShell(input: {
  readonly id: string;
  readonly tags: ReadonlyArray<string>;
  readonly running?: boolean;
}): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    id: ThreadId.make(input.id),
    runtime: input.running
      ? {
          status: "running",
          activeRunId: "run-1",
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: null,
          lastError: null,
          updatedAt: "2026-12-01T00:00:00.000Z",
        }
      : null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    archivedAt: null,
    deletedAt: null,
    updatedAt: "2026-12-01T00:00:00.000Z",
    source: { tags: [...input.tags] },
  } as unknown as EnvironmentThreadShell;
}

describe("mobile bot state selectors", () => {
  afterEach(() => {
    shells.clear();
    registry.current?.dispose();
    registry.current = null;
  });

  it("reflects running dispatched threads in bot activity without seating a bot on those threads", () => {
    registry.current = AtomRegistry.make();
    const botThread = makeShell({ id: "thread-main", tags: [botThreadTag(BOT_ID)] });
    const dispatched = makeShell({
      id: "thread-dispatched",
      tags: [botDispatchedTag(BOT_ID)],
      running: true,
    });
    for (const shell of [botThread, dispatched]) {
      shells.set(threadKey(scopeThreadRef(ENV_ID, shell.id)), shell);
    }

    expect(useBotActivity(ENV_ID, BOT_ID)).toBe("thinking");
    expect(useThreadBotStatus(scopeThreadRef(ENV_ID, dispatched.id))).toBeNull();
    expect(useThreadBotStatus(scopeThreadRef(ENV_ID, botThread.id))).toEqual({
      botId: BOT_ID,
      activity: "idle",
    });
  });
});
