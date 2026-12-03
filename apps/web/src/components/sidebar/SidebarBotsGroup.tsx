import { useAtomValue } from "@effect/atom-react";
import { sortBots } from "@t3tools/client-runtime/bots";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { Bot, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { BotAvatar } from "../bots/BotAvatar";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";

const sidebarBotsAtom = environmentAtomList("web-sidebar-bots", (environmentId) =>
  serverEnvironment.botsLive({ environmentId, input: {} }),
);

/** Each bot opens its main thread. Hidden while no connected environment has a bot. */
export function SidebarBotsGroup({ activeThreadKey }: { readonly activeThreadKey: string | null }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  const { environments } = useEnvironments();
  const connectedIds = environments.flatMap((environment) =>
    environment.connection.phase === "connected" && environment.serverConfig !== null
      ? [environment.environmentId]
      : [],
  );
  const results = useAtomValue(sidebarBotsAtom(environmentIdsKey(connectedIds)));
  const rows: Array<{ readonly environmentId: EnvironmentId; readonly bot: Bot }> = [];
  results.forEach((result, index) => {
    const bots = AsyncResult.getOrElse(result, () => null)?.bots ?? [];
    for (const bot of sortBots(bots)) rows.push({ environmentId: connectedIds[index]!, bot });
  });
  if (rows.length === 0) return null;
  return (
    <div role="group" aria-label={gt`Bots`} className="mb-1">
      <CollapsibleSectionHeader expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {gt`Bots`}
      </CollapsibleSectionHeader>
      {expanded ? (
        <ul className="flex flex-col gap-px">
          {rows.map(({ environmentId, bot }) => {
            const threadRef =
              bot.mainThreadId === null ? null : scopeThreadRef(environmentId, bot.mainThreadId);
            const active = threadRef !== null && scopedThreadKey(threadRef) === activeThreadKey;
            const content = (
              <>
                <BotAvatar avatar={bot.avatar} displayName={bot.displayName} size="sm" />
                <span className="min-w-0 truncate">{bot.displayName}</span>
              </>
            );
            const className = cn(
              "flex h-8 min-w-0 items-center gap-2 rounded-md px-2 text-sm text-sidebar-foreground/90",
              active && "bg-sidebar-row-active text-sidebar-foreground",
            );
            return (
              <li key={`${environmentId}:${bot.id}`}>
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
