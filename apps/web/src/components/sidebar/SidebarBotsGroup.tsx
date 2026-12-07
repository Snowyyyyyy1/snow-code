import { useAtomValue } from "@effect/atom-react";
import {
  type BotRow,
  type EnvironmentBot,
  botRowMachine,
  botRows,
} from "@t3tools/client-runtime/bots";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { BotGroup, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { UsersIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { carryDraftPrompt } from "~/lib/carryDraftPrompt";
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
  | ({ readonly kind: "bot" } & BotRow)
  | { readonly kind: "group"; readonly environmentId: EnvironmentId; readonly group: BotGroup };

const mainThreadRef = ({ environmentId, bot }: EnvironmentBot) =>
  bot.mainThreadId === null ? null : scopeThreadRef(environmentId, bot.mainThreadId);

/**
 * The rows the Bots group shows, one per bot however many computers hold a record of it, and
 * the keys of every thread those rows stand for.
 */
function useSidebarBots(): {
  readonly rows: ReadonlyArray<SidebarBotRow>;
  readonly threadKeys: ReadonlySet<string>;
} {
  const { environments } = useEnvironments();
  const connectedIds = environments.flatMap((environment) =>
    environment.connection.phase === "connected" && environment.serverConfig !== null
      ? [environment.environmentId]
      : [],
  );
  const results = useAtomValue(sidebarBotsAtom(environmentIdsKey(connectedIds)));
  const groupResults = useAtomValue(sidebarBotGroupsAtom(environmentIdsKey(connectedIds)));
  const records = results.flatMap((result, index) =>
    (AsyncResult.getOrElse(result, () => null)?.bots ?? []).map((bot) => ({
      environmentId: connectedIds[index]!,
      bot,
    })),
  );
  const rows: Array<SidebarBotRow> = botRows(records).map((row) => ({ kind: "bot", ...row }));
  groupResults.forEach((result, index) => {
    const groups = AsyncResult.getOrElse(result, () => null)?.groups ?? [];
    for (const group of groups) {
      rows.push({ kind: "group", environmentId: connectedIds[index]!, group });
    }
  });
  // Every record's main thread, the read-only copies too: the bot's row stands for all of them.
  const threadKeys = new Set([
    ...records.flatMap((record) => {
      const ref = mainThreadRef(record);
      return ref === null ? [] : [scopedThreadKey(ref)];
    }),
    ...rows.flatMap((row) =>
      row.kind === "group" && row.group.threadId !== null
        ? [scopedThreadKey(scopeThreadRef(row.environmentId, row.group.threadId))]
        : [],
    ),
  ]);
  return { rows, threadKeys };
}

/** Keys of the threads the Bots group stands for, so the thread list does not list them again. */
export function useSidebarBotThreadKeys(): ReadonlySet<string> {
  return useSidebarBots().threadKeys;
}

/**
 * Each bot opens its main thread on the computer that runs it, and each group chat its thread.
 * A bot that moved keeps its one row and names that computer; while that computer is not
 * connected, the row opens the read-only copy here. Hidden while no connected environment has
 * a bot or a group.
 */
export function SidebarBotsGroup({ activeThreadKey }: { readonly activeThreadKey: string | null }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  const activities = useBotActivities();
  const { environments } = useEnvironments();
  const { rows } = useSidebarBots();
  if (rows.length === 0) return null;
  const environmentLabel = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label;
  return (
    <div role="group" aria-label={gt`Bots`} className="mb-1">
      <CollapsibleSectionHeader expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {gt`Bots`}
      </CollapsibleSectionHeader>
      {expanded ? (
        <ul className="flex flex-col gap-px">
          {rows.map((row) => {
            const { environmentId } = row;
            const threadRef =
              row.kind === "bot"
                ? mainThreadRef(row)
                : row.group.threadId === null
                  ? null
                  : scopeThreadRef(environmentId, row.group.threadId);
            const copyRefs =
              row.kind === "bot" ? row.copies.flatMap((copy) => mainThreadRef(copy) ?? []) : [];
            const active = [threadRef, ...copyRefs].some(
              (ref) => ref !== null && scopedThreadKey(ref) === activeThreadKey,
            );
            const machine = row.kind === "bot" ? botRowMachine(row, environmentLabel) : null;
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
                  {machine === null ? null : (
                    <span
                      className={cn(
                        "ml-auto shrink-0 truncate text-xs text-muted-foreground",
                        row.offline && "italic",
                      )}
                    >
                      {row.offline ? gt`${{ machine }} · offline` : machine}
                    </span>
                  )}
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
                    title={
                      machine === null
                        ? undefined
                        : row.kind === "bot" && row.offline
                          ? gt`Runs on ${{ machine }}, which is not connected. This is the history so far.`
                          : gt`Runs on ${{ machine }}`
                    }
                    // Unsent text from a copy the bot left behind follows it to where it runs.
                    onClick={() => {
                      for (const copy of copyRefs) carryDraftPrompt(copy, threadRef);
                    }}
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
