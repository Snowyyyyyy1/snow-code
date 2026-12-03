import { sortBots, threadBot } from "@t3tools/client-runtime/bots";
import type { Bot, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";

import { useThreadShell } from "./entities";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";

/** The environment's bots, primary first, or null until they load. */
export function useEnvironmentBots(environmentId: EnvironmentId | null): ReadonlyArray<Bot> | null {
  const bots = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.botsLive({ environmentId, input: {} }),
  ).data?.bots;
  return bots === undefined ? null : sortBots(bots);
}

/** The bot a server thread is tagged with, or null. */
export function useThreadBot(threadRef: ScopedThreadRef | null): Bot | null {
  const tags = useThreadShell(threadRef)?.source.tags;
  const bots = useEnvironmentBots(tags?.length ? (threadRef?.environmentId ?? null) : null);
  return threadBot(bots, tags);
}
