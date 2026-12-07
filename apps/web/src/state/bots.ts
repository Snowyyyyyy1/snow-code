import { useAtomValue } from "@effect/atom-react";
import {
  type BotActivity,
  botActivity,
  botLiveItemActivity,
  botThreadActivity,
} from "@t3tools/client-runtime/bot-activity";
import { listedBots, threadBot } from "@t3tools/client-runtime/bots";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import {
  type Bot,
  type BotId,
  botIdFromThreadTags,
  botOwnerIdFromThreadTags,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { useThreadShell } from "./entities";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { environmentThreadDetails, environmentThreadShells } from "./threads";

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

/** The bot a server thread is tagged with, or null; a bot that moved away is its read-only copy. */
export function useThreadBot(threadRef: ScopedThreadRef | null): Bot | null {
  const tags = useThreadShell(threadRef)?.source.tags;
  const bots = useEnvironmentBotRecords(tags?.length ? (threadRef?.environmentId ?? null) : null);
  return threadBot(bots, tags);
}

const botActivityKey = (environmentId: EnvironmentId, botId: BotId) =>
  JSON.stringify([environmentId, botId]);

const sameActivities = (
  left: ReadonlyMap<string, BotActivity>,
  right: ReadonlyMap<string, BotActivity>,
) => left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);

// Reads every shell, hidden ones too: a tag filter that hides bot threads must not hide their work.
let previousBotActivities: ReadonlyMap<string, BotActivity> = new Map();
const botActivitiesAtom = Atom.make((get) => {
  const threadsByBot = new Map<string, Array<EnvironmentThreadShell>>();
  for (const ref of get(environmentThreadShells.threadRefsAtom)) {
    const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
    const botId = shell === null ? undefined : botOwnerIdFromThreadTags(shell.source.tags);
    if (shell === null || botId === undefined) continue;
    const key = botActivityKey(shell.environmentId, botId);
    const threads = threadsByBot.get(key);
    if (threads === undefined) threadsByBot.set(key, [shell]);
    else threads.push(shell);
  }
  const next = new Map<string, BotActivity>();
  for (const [key, threads] of threadsByBot) {
    const activity = botActivity(threads);
    if (activity !== "idle") next.set(key, activity);
  }
  if (sameActivities(previousBotActivities, next)) return previousBotActivities;
  previousBotActivities = next;
  return next;
}).pipe(Atom.withLabel("web-bot-activities"));

/** What each bot is doing across its loaded threads; read one with `botActivityIn`. */
export function useBotActivities(): ReadonlyMap<string, BotActivity> {
  return useAtomValue(botActivitiesAtom);
}

export const botActivityIn = (
  activities: ReadonlyMap<string, BotActivity>,
  environmentId: EnvironmentId,
  botId: BotId,
): BotActivity => activities.get(botActivityKey(environmentId, botId)) ?? "idle";

const threadBotActivityAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get): BotActivity => {
    const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
    if (shell === null || botIdFromThreadTags(shell.source.tags) === undefined) return "idle";
    const activeRunId = threadRuntimeIsActive(shell.runtime) ? shell.runtime?.activeRunId : null;
    const live = activeRunId
      ? botLiveItemActivity(
          get(environmentThreadDetails.quietVisibleTurnItemsAtom(ref)).flatMap(({ item }) =>
            item.runId === activeRunId ? [item] : [],
          ),
        )
      : null;
    return botThreadActivity(shell, live);
  }).pipe(Atom.withLabel(`web-thread-bot-activity:${key}`));
});

const IDLE_BOT_ACTIVITY_ATOM = Atom.make<BotActivity>("idle");

/** What the bot in an open thread is doing, refined by its active run's items. */
export function useThreadBotActivity(threadRef: ScopedThreadRef | null): BotActivity {
  return useAtomValue(
    threadRef === null ? IDLE_BOT_ACTIVITY_ATOM : threadBotActivityAtomFamily(threadKey(threadRef)),
  );
}
