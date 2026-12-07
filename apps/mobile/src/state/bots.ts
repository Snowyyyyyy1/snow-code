import { useAtomValue } from "@effect/atom-react";
import {
  botActivity,
  botThreadActivity,
  botLiveItemActivity,
  type BotActivity,
} from "@t3tools/client-runtime/bot-activity";
import { listedBots, sortBots, threadBot } from "@t3tools/client-runtime/bots";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
  botIdFromThreadTags,
  botOwnerIdFromThreadTags,
  botRunsHere,
  type Bot,
  type BotId,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMemo } from "react";

import { scopedThreadKey } from "../lib/scopedEntities";
import { useEnvironmentQuery } from "./query";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentThreadDetails, environmentThreadShells } from "./threads";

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

/** The bots that run on their environment; a bot that moved away is left out. */
const listedEnvironmentBotsAtom = Atom.make((get): ReadonlyArray<EnvironmentBot> =>
  get(environmentBotsAtom).filter(({ bot }) => botRunsHere(bot)),
).pipe(Atom.withLabel("mobile:bots:listed"));

export function useAllEnvironmentBots(): ReadonlyArray<EnvironmentBot> {
  return useAtomValue(listedEnvironmentBotsAtom);
}

/** Keys of the bots' main threads, which the Bots group lists instead of the thread list. */
const botMainThreadKeysAtom = Atom.make(
  (get): ReadonlySet<string> =>
    new Set(
      get(environmentBotsAtom).flatMap(({ environmentId, bot }) =>
        bot.mainThreadId === null ? [] : [scopedThreadKey(environmentId, bot.mainThreadId)],
      ),
    ),
).pipe(Atom.withLabel("mobile:bots:main-thread-keys"));

/** The thread list's threads without the bots' main threads, which the Bots group lists; search keeps them. */
export function useWithoutBotMainThreads<
  T extends { readonly environmentId: EnvironmentId; readonly id: ThreadId },
>(threads: ReadonlyArray<T>, searching: boolean): ReadonlyArray<T> {
  const botThreadKeys = useAtomValue(botMainThreadKeysAtom);
  return useMemo(
    () =>
      botThreadKeys.size === 0 || searching
        ? threads
        : threads.filter(
            (thread) => !botThreadKeys.has(scopedThreadKey(thread.environmentId, thread.id)),
          ),
    [threads, botThreadKeys, searching],
  );
}

function useEnvironmentBotRecords(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.botsLive({ environmentId, input: {} }),
  ).data?.bots;
}

/** The bots that run on the environment, primary first, or null until they load. */
export function useEnvironmentBots(environmentId: EnvironmentId | null): ReadonlyArray<Bot> | null {
  const bots = useEnvironmentBotRecords(environmentId);
  return bots === undefined ? null : listedBots(bots);
}

/** The bot a thread's tags name, or null; a bot that moved away is its read-only copy. */
export function useThreadBot(
  environmentId: EnvironmentId | null,
  tags: ReadonlyArray<string> | undefined,
): Bot | null {
  const bots = useEnvironmentBotRecords(tags?.length ? environmentId : null);
  return threadBot(bots, tags);
}

// One atom per bot or thread, so an avatar re-renders when its activity changes, not on every
// shell update or streamed delta.
const botActivityAtom = Atom.family((key: string) => {
  const [environmentId, botId] = key.split("\u0000");
  return Atom.make((get) =>
    botActivity(
      get(environmentThreadShells.threadShellsAtom).filter(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.deletedAt === null &&
          botOwnerIdFromThreadTags(thread.source.tags) === botId,
      ),
    ),
  ).pipe(Atom.withLabel(`mobile:bots:activity:${key}`));
});

/** What a bot is doing across its threads in the environment. */
export function useBotActivity(environmentId: EnvironmentId, botId: BotId): BotActivity {
  return useAtomValue(botActivityAtom(`${environmentId}\u0000${botId}`));
}

const threadLiveBotActivityAtom = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) => {
    const runtime = get(environmentThreadShells.threadShellAtom(ref))?.runtime;
    if (!runtime?.activeRunId || !threadRuntimeIsActive(runtime)) return null;
    const runId = runtime.activeRunId;
    return botLiveItemActivity(
      get(environmentThreadDetails.quietVisibleTurnItemsAtom(ref))
        .filter(({ item }) => item.runId === runId)
        .map(({ item }) => item),
    );
  }).pipe(Atom.withLabel(`mobile:bots:live-activity:${key}`));
});

/** The open thread's newest running work item as an activity, from the items already loaded. */
export function useThreadLiveBotActivity(ref: ScopedThreadRef): BotActivity | null {
  return useAtomValue(threadLiveBotActivityAtom(threadKey(ref)));
}

export interface ThreadBotStatus {
  readonly botId: BotId;
  readonly activity: BotActivity;
}

const sameThreadBotStatus = (left: ThreadBotStatus | null, right: ThreadBotStatus | null) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.botId === right.botId &&
    left.activity === right.activity);

const threadBotStatusAtom = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get): ThreadBotStatus | null => {
    const shell = get(environmentThreadShells.threadShellAtom(ref));
    const botId = shell ? botIdFromThreadTags(shell.source.tags) : undefined;
    if (!shell || botId === undefined) return null;
    return { botId, activity: botThreadActivity(shell, get(threadLiveBotActivityAtom(key))) };
  }).pipe(
    Atom.withEquality(sameThreadBotStatus),
    Atom.withLabel(`mobile:bots:thread-status:${key}`),
  );
});

/** The bot an open thread works as and what it is doing, or null for a thread without one. */
export function useThreadBotStatus(ref: ScopedThreadRef): ThreadBotStatus | null {
  return useAtomValue(threadBotStatusAtom(threadKey(ref)));
}
