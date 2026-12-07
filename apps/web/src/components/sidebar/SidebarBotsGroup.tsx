import { useAtomValue } from "@effect/atom-react";
import { listedBots } from "@t3tools/client-runtime/bots";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { Bot, BotGroup, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { UsersIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { botActivityIn, useBotActivities } from "../../state/bots";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { BotAvatar } from "../bots/BotAvatar";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";

const sidebarBotsAtom = environmentAtomList("web-sidebar-bots", (environmentId) =>
  serverEnvironment.botsLive({ environmentId, input: {} }),
);
const sidebarBotGroupsAtom = environmentAtomList("web-sidebar-bot-groups", (environmentId) =>
  serverEnvironment.botGroups({ environmentId, input: {} }),
);

type SidebarBotRow =
  | { readonly kind: "bot"; readonly environmentId: EnvironmentId; readonly bot: Bot }
  | { readonly kind: "group"; readonly environmentId: EnvironmentId; readonly group: BotGroup };

/** The rows the Bots group shows, and the main threads of bots that moved to another computer. */
function useSidebarBots(): {
  readonly rows: ReadonlyArray<SidebarBotRow>;
  readonly movedMainThreadKeys: ReadonlyArray<string>;
} {
  const { environments } = useEnvironments();
  const connectedIds = environments.flatMap((environment) =>
    environment.connection.phase === "connected" && environment.serverConfig !== null
      ? [environment.environmentId]
      : [],
  );
  const results = useAtomValue(sidebarBotsAtom(environmentIdsKey(connectedIds)));
  const groupResults = useAtomValue(sidebarBotGroupsAtom(environmentIdsKey(connectedIds)));
  const rows: Array<SidebarBotRow> = [];
  const movedMainThreadKeys: Array<string> = [];
  results.forEach((result, index) => {
    const environmentId = connectedIds[index]!;
    const bots = AsyncResult.getOrElse(result, () => null)?.bots ?? [];
    for (const bot of listedBots(bots)) rows.push({ kind: "bot", environmentId, bot });
    for (const bot of bots) {
      if (bot.home?.state !== "moved" || bot.mainThreadId === null) continue;
      movedMainThreadKeys.push(scopedThreadKey(scopeThreadRef(environmentId, bot.mainThreadId)));
    }
  });
  groupResults.forEach((result, index) => {
    const groups = AsyncResult.getOrElse(result, () => null)?.groups ?? [];
    for (const group of groups) {
      rows.push({ kind: "group", environmentId: connectedIds[index]!, group });
    }
  });
  return { rows, movedMainThreadKeys };
}

const rowThreadId = (row: SidebarBotRow) =>
  row.kind === "bot" ? row.bot.mainThreadId : row.group.threadId;

/** Keys of the threads the Bots group lists, so the thread list does not list them again. */
export function useSidebarBotThreadKeys(): ReadonlySet<string> {
  const { rows, movedMainThreadKeys } = useSidebarBots();
  // A moved bot's main thread here is its read-only copy, so it is not listed either.
  return new Set([
    ...movedMainThreadKeys,
    ...rows.flatMap((row) => {
      const threadId = rowThreadId(row);
      return threadId === null
        ? []
        : [scopedThreadKey(scopeThreadRef(row.environmentId, threadId))];
    }),
  ]);
}

/**
 * Each bot opens its main thread, and each group chat its thread. Hidden while no connected
 * environment has either.
 */
export function SidebarBotsGroup({ activeThreadKey }: { readonly activeThreadKey: string | null }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  const activities = useBotActivities();
  const { rows } = useSidebarBots();
  if (rows.length === 0) return null;
  return (
    <div role="group" aria-label={gt`Bots`} className="mb-1">
      <CollapsibleSectionHeader expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {gt`Bots`}
      </CollapsibleSectionHeader>
      {expanded ? (
        <ul className="flex flex-col gap-px">
          {rows.map((row) => {
            const { environmentId } = row;
            const threadId = rowThreadId(row);
            const threadRef = threadId === null ? null : scopeThreadRef(environmentId, threadId);
            const active = threadRef !== null && scopedThreadKey(threadRef) === activeThreadKey;
            const content: ReactNode =
              row.kind === "bot" ? (
                <>
                  <BotAvatar
                    avatar={row.bot.avatar}
                    displayName={row.bot.displayName}
                    source={{ environmentId, botId: row.bot.id }}
                    activity={botActivityIn(activities, environmentId, row.bot.id)}
                    size="base"
                  />
                  <span className="min-w-0 truncate">{row.bot.displayName}</span>
                </>
              ) : (
                <>
                  <span className="flex size-6 shrink-0 items-center justify-center">
                    <UsersIcon aria-hidden className="size-3.5 text-muted-foreground" />
                  </span>
                  <span className="min-w-0 truncate">{row.group.title}</span>
                </>
              );
            const className = cn(
              "flex h-8 min-w-0 items-center gap-2 rounded-md px-2 text-sm text-sidebar-foreground/90",
              active && "bg-sidebar-row-active text-sidebar-foreground",
            );
            return (
              <li key={`${environmentId}:${row.kind === "bot" ? row.bot.id : row.group.id}`}>
                {threadRef === null ? (
                  <span className={cn(className, "opacity-60")}>{content}</span>
                ) : (
                  <Link
                    to="/$environmentId/$threadId"
                    params={buildThreadRouteParams(threadRef)}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      className,
                      "outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    )}
                  >
                    {content}
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
