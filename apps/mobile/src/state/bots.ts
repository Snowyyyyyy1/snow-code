import { useAtomValue } from "@effect/atom-react";
import { sortBots, threadBot } from "@t3tools/client-runtime/bots";
import type { Bot, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { useEnvironmentQuery } from "./query";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";

export interface EnvironmentBot {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}

/** Every connected environment's bots, primary first within each environment. */
const environmentBotsAtom = Atom.make((get): ReadonlyArray<EnvironmentBot> => {
  const rows: EnvironmentBot[] = [];
  for (const environmentId of get(environmentServerConfigsAtom).keys()) {
    const result = get(serverEnvironment.botsLive({ environmentId, input: {} }));
    const bots = AsyncResult.getOrElse(result, () => null)?.bots ?? [];
    for (const bot of sortBots(bots)) rows.push({ environmentId, bot });
  }
  return rows;
}).pipe(Atom.withLabel("mobile:bots:all-environments"));

export function useAllEnvironmentBots(): ReadonlyArray<EnvironmentBot> {
  return useAtomValue(environmentBotsAtom);
}

/** The environment's bots, primary first, or null until they load. */
export function useEnvironmentBots(environmentId: EnvironmentId | null): ReadonlyArray<Bot> | null {
  const bots = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.botsLive({ environmentId, input: {} }),
  ).data?.bots;
  return bots === undefined ? null : sortBots(bots);
}

/** The bot a thread's tags name, or null. */
export function useThreadBot(
  environmentId: EnvironmentId | null,
  tags: ReadonlyArray<string> | undefined,
): Bot | null {
  const bots = useEnvironmentBots(tags?.length ? environmentId : null);
  return threadBot(bots, tags);
}
