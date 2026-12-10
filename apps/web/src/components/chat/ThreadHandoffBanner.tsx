import { useAtomValue } from "@effect/atom-react";
import {
  BOT_HOME_OFFLINE_AFTER_MS,
  botHomeOffline,
  botHomeReach,
} from "@t3tools/client-runtime/bots";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadAwaitsAdoption,
  threadHandoffClosesComposer,
} from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { type ScopedThreadRef, isBotMoveId } from "@t3tools/contracts";
import { Navigate, useNavigate } from "@tanstack/react-router";
import { msg, useGT } from "gt-react";
import { ArrowUpRightIcon, MonitorUpIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useDelayedStatus } from "~/hooks/useDelayedStatus";
import { m, type MessageResolver } from "~/i18n/messages";
import { carryDraftPrompt } from "~/lib/carryDraftPrompt";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useBotMoveCopy } from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { useEnvironmentPresentation } from "~/state/presentation";
import {
  canMoveThreadsAtom,
  dismissedThreadHandoffsAtom,
  openThreadHandoffDialog,
  threadHandoffEnvironment,
} from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type HandoffShell = Pick<EnvironmentThreadShell, "environmentId" | "id" | "handoff"> & {
  readonly linkOrigin?: EnvironmentThreadShell["linkOrigin"];
};

/** Why the composer is closed while a thread moves away, or null when it is open. */
export function threadHandoffSendBlockReason(
  shell: Pick<EnvironmentThreadShell, "handoff"> | null | undefined,
  resolve: MessageResolver = m,
): string | null {
  const handoff = shell?.handoff;
  if (!threadHandoffClosesComposer(handoff)) return null;
  return handoff.state === "departing"
    ? resolve(msg`Moving to ${{ machine: handoff.label }}`)
    : resolve(msg`Continues on ${{ machine: handoff.label }}`);
}

/**
 * A bot's thread while this client is not connected to the bot's home computer: the copy its
 * move left here, or the thread there that the copy continues as. `offline` turns true only once
 * the connection has stayed down for `BOT_HOME_OFFLINE_AFTER_MS`, or was settled down from the
 * start, so a reconnect does not flash the offline view.
 */
export interface BotHomeAway {
  readonly offline: boolean;
  /** For the thread there: the copy here to show once its computer is offline. */
  readonly copy: ScopedThreadRef | null;
}

/**
 * Read once per chat view, which stays mounted across threads, so the wait carries on when the
 * view switches from the thread there to the copy here.
 */
export function useBotHomeAway(shell: HandoffShell | null | undefined): BotHomeAway | null {
  const copy = useBotMoveCopy(shell == null ? null : scopeThreadRef(shell.environmentId, shell.id));
  const handoff = shell?.handoff;
  // A copy names its bot's computer itself; it may also continue an older copy, which is no use.
  const copyHome =
    handoff?.state === "departed" && isBotMoveId(handoff.handoffId) ? handoff.environmentId : null;
  const thereCopy = copyHome === null ? copy : null;
  const homeId = copyHome ?? (thereCopy !== null && shell != null ? shell.environmentId : null);
  const { presentation } = useEnvironmentPresentation(homeId);
  const reach = botHomeReach(presentation?.connection.phase ?? null);
  const waitedOut = useDelayedStatus(
    homeId ?? "",
    homeId !== null && reach === "connecting" ? reach : null,
    BOT_HOME_OFFLINE_AFTER_MS,
  );
  if (homeId === null || reach === "connected") return null;
  return { offline: botHomeOffline(reach, waitedOut !== null), copy: thereCopy };
}

/**
 * Takes the client to where a moved thread continues, so the conversation reads as one thread:
 * its own connection to that machine when it has one, else a view over the link that pairs
 * with the machine by itself. A bot's former main thread stays put without a connection: the
 * bot's row opened it on purpose, as the history so far while its computer is out of reach.
 */
export function ThreadHandoffFollower({
  shell,
  botHome,
}: {
  readonly shell: HandoffShell | null | undefined;
  readonly botHome: BotHomeAway | null;
}) {
  const connected = useConnectedEnvironmentIds();
  // The bot's computer stayed out of reach: its thread there gives way to the copy here.
  if (botHome?.offline === true && botHome.copy !== null) {
    return (
      <Navigate
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(botHome.copy)}
        replace
      />
    );
  }
  const handoff = shell?.handoff;
  if (shell == null || handoff?.state !== "departed") return null;
  const here = scopeThreadRef(shell.environmentId, shell.id);
  const there = scopeThreadRef(handoff.environmentId, handoff.threadId);
  if (connected.includes(handoff.environmentId)) return <FollowThread from={here} to={there} />;
  return isBotMoveId(handoff.handoffId) ? null : (
    <Navigate
      to="/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId"
      params={linkedThreadRouteParams({ viaEnvironmentId: shell.environmentId, ...there })}
      search={{ connect: true }}
      replace
    />
  );
}

/** Opens the thread a conversation continues as, with the unsent text typed here. */
function FollowThread({
  from,
  to,
}: {
  readonly from: ScopedThreadRef;
  readonly to: ScopedThreadRef;
}) {
  const navigate = useNavigate();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- redirects the router to where the thread continues, taking its unsent text along
  useEffect(() => {
    carryDraftPrompt(from, to);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(to),
      replace: true,
    });
  }, [from, to, navigate]);
  return null;
}

/**
 * The notice for a thread's move to a linked machine: waiting (with a way to keep it here),
 * under way, moved (with a way to open it there), or failed (with a way to try again).
 */
export function useThreadHandoffBannerItem(
  shell: HandoffShell | null | undefined,
  botHome: BotHomeAway | null,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const navigate = useNavigate();
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const adopt = useAtomCommand(threadHandoffEnvironment.adopt, { reportFailure: false });
  const [adopting, setAdopting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const connected = useConnectedEnvironmentIds();
  const dismissed = useAtomValue(dismissedThreadHandoffsAtom);
  const canMove = useAtomValue(
    canMoveThreadsAtom(shell?.environmentId ?? ("" as HandoffShell["environmentId"])),
  );
  // Adopting is local to this machine, so it does not need linked environments switched on.
  const canAdopt = useAtomValue(
    threadHandoffEnvironment.adopt.permissionAtom(shell?.environmentId ?? null),
  );
  const handoff = shell?.handoff ?? null;
  if (shell != null && handoff === null && threadAwaitsAdoption(shell)) {
    const origin = shell.linkOrigin?.label ?? "";
    return {
      id: `thread-handoff:${shell.id}:adopt`,
      variant: "info",
      icon: <MonitorUpIcon />,
      title: gt`This thread was moved here over a limited link`,
      description: gt`Its agent can change only what ${{ origin }} started here and cannot use this machine's links, until you make it a normal thread.`,
      ...(canAdopt
        ? {
            actions: (
              <Button
                size="xs"
                variant="ghost"
                disabled={adopting}
                onClick={() => {
                  setAdopting(true);
                  void adopt({
                    environmentId: shell.environmentId,
                    input: { threadId: shell.id },
                  }).then((result) => {
                    setAdopting(false);
                    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
                    const error = squashAtomCommandFailure(result);
                    toastManager.add(
                      stackedThreadToast({
                        type: "error",
                        title: gt`Could not make it a normal thread`,
                        ...(error instanceof Error ? { description: error.message } : {}),
                      }),
                    );
                  });
                }}
              >
                {gt`Make it a normal thread`}
              </Button>
            ),
          }
        : {}),
    };
  }
  if (shell == null || handoff === null) return null;
  const id = `thread-handoff:${shell.id}:${handoff.handoffId}:${handoff.state}`;
  const icon = <MonitorUpIcon />;
  const machine = handoff.label;
  switch (handoff.state) {
    case "pending":
      return {
        id,
        variant: "info",
        icon,
        title: gt`Moving to ${{ machine }} when this turn ends`,
        description: gt`Sending a message keeps it here instead.`,
        actions: (
          <Button
            size="xs"
            variant="ghost"
            disabled={cancelling || !canMove}
            onClick={() => {
              setCancelling(true);
              void cancel({
                environmentId: shell.environmentId,
                input: { threadId: shell.id },
              }).then((result) => {
                setCancelling(false);
                if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
                const error = squashAtomCommandFailure(result);
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: gt`Could not cancel the move`,
                    ...(error instanceof Error ? { description: error.message } : {}),
                  }),
                );
              });
            }}
          >
            {gt`Keep it here`}
          </Button>
        ),
      };
    case "departing":
      return { id, variant: "info", icon, title: gt`Moving to ${{ machine }}…` };
    case "departed": {
      const there = scopeThreadRef(handoff.environmentId, handoff.threadId);
      // A bot's copy while its computer is out of reach: wait quietly before calling it offline.
      if (botHome !== null && botHome.copy === null && !botHome.offline) {
        return {
          id,
          variant: "info",
          icon: <Spinner size="sm" />,
          title: gt`Connecting to ${{ machine }}…`,
        };
      }
      return {
        id,
        variant: "info",
        icon,
        title:
          botHome !== null && botHome.copy === null
            ? gt`${{ environment: machine }} is offline`
            : gt`This thread continues on ${{ machine }}`,
        description: gt`This copy is read-only.`,
        actions: (
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              // Without a connection to that machine, this one reads the thread over its link.
              void (connected.includes(handoff.environmentId)
                ? navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(there),
                  })
                : navigate({
                    to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
                    params: linkedThreadRouteParams({
                      viaEnvironmentId: shell.environmentId,
                      ...there,
                    }),
                  }))
            }
          >
            {gt`Open on ${{ machine }}`}
            <ArrowUpRightIcon />
          </Button>
        ),
      };
    }
    case "failed":
      if (dismissed.has(handoff.handoffId)) return null;
      return {
        id,
        variant: "error",
        icon: <TriangleAlertIcon />,
        title: gt`Could not move to ${{ machine }}`,
        description: handoff.lastError,
        ...(canMove
          ? {
              actions: (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    openThreadHandoffDialog(scopeThreadRef(shell.environmentId, shell.id))
                  }
                >
                  {gt`Try again`}
                </Button>
              ),
            }
          : {}),
        dismissLabel: gt`Dismiss`,
        onDismiss: () => {
          // Hidden here at once; clearing it on the environment closes it on every client.
          appAtomRegistry.set(
            dismissedThreadHandoffsAtom,
            new Set([...dismissed, handoff.handoffId]),
          );
          void cancel({
            environmentId: shell.environmentId,
            input: { threadId: shell.id, handoffId: handoff.handoffId },
          });
        },
      };
  }
}
