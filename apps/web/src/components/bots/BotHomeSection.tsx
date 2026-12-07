import { useAtomValue } from "@effect/atom-react";
import { isBotMoveBusyRefusal } from "@t3tools/client-runtime/bots";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { Bot, BotMoveInput, EnvironmentId } from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ArrowUpRightIcon, MonitorUpIcon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useEnvironmentMachines, useEnvironments } from "~/state/environments";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { failureMessage } from "../settings/botsSettings.logic";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";

/**
 * Which computer runs the bot: a way to move it to a linked one, the move while it is under way
 * (with a way to keep it here), or, on the copy it left behind, where it runs now.
 */
export function BotHomeSection({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const canWrite = useAtomValue(serverEnvironment.moveBot.permissionAtom(environmentId));
  const keepHere = useAtomCommand(serverEnvironment.keepBotHere, { reportFailure: false });
  const [moving, setMoving] = useState(false);
  // Name the computer: the panel may show a bot of a remote environment.
  const machine = useEnvironments().environments.find(
    (environment) => environment.environmentId === environmentId,
  )?.label;
  const home = bot.home;

  if (home?.state === "moved") {
    return (
      <div
        className="space-y-2 rounded-lg border border-info/40 bg-info/8 p-3 text-xs"
        data-testid="bot-home-moved"
      >
        <p className="font-medium text-foreground">
          {gt`This bot runs on ${{ machine: home.label }} now`}
        </p>
        <p className="text-muted-foreground">
          <T>This copy is read-only.</T>
        </p>
        {bot.mainThreadId === null ? null : (
          <Button
            size="xs"
            variant="outline"
            // Its main thread here moved too, and opens where it continues.
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, bot.mainThreadId!)),
              })
            }
          >
            {gt`Open the bot on ${{ machine: home.label }}`}
            <ArrowUpRightIcon />
          </Button>
        )}
      </div>
    );
  }

  if (home?.state === "moving") {
    const keep = async () => {
      const first = `${gt`Keep ${{ name: bot.displayName }} on this computer?`}\n${gt`The move to ${{ machine: home.label }} stops here.`}`;
      if (!((await requestConfirmDialog(first)) ?? window.confirm(first))) return;
      const second = `${gt`If ${{ machine: home.label }} already took it, you will have two copies of ${{ name: bot.displayName }} that each change on their own.`}\n${gt`Keep it here anyway?`}`;
      const confirmed =
        (await requestConfirmDialog(second, { variant: "destructive" })) ?? window.confirm(second);
      if (!confirmed) return;
      const outcome = await keepHere({ environmentId, input: { id: bot.id } });
      if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not keep the bot here`,
            description: failureMessage(outcome),
          }),
        );
      }
    };
    return (
      <div
        className="space-y-2 rounded-lg border border-border/70 bg-card/40 p-3 text-xs"
        data-testid="bot-home-moving"
      >
        <p className="flex items-center gap-2 font-medium text-foreground">
          <Spinner size="sm" />
          {gt`Moving to ${{ machine: home.label }}…`}
        </p>
        <p className="text-muted-foreground">
          {home.lastError === undefined
            ? gt`It takes no changes until the move ends.`
            : gt`${{ machine: home.label }} has not answered: ${{ reason: home.lastError }}. The move tries again by itself.`}
        </p>
        <Button size="xs" variant="ghost" disabled={!canWrite} onClick={() => void keep()}>
          <T>Keep it on this computer</T>
        </Button>
      </div>
    );
  }

  return (
    <>
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-xs">
        <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
          <MonitorUpIcon className="size-3.5 shrink-0" />
          {machine === undefined ? (
            <T>Runs on this computer</T>
          ) : (
            <T>
              Runs on <Var>{machine}</Var>
            </T>
          )}
        </span>
        <Button
          size="xs"
          variant="ghost"
          disabled={!canWrite || bot.mainThreadId === null}
          data-testid="bot-home-move"
          onClick={() => setMoving(true)}
        >
          <T>Move to another computer…</T>
        </Button>
      </div>
      {moving ? (
        <BotMoveDialog environmentId={environmentId} bot={bot} onClose={() => setMoving(false)} />
      ) : null}
    </>
  );
}

function BotMoveDialog({
  environmentId,
  bot,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const machines = useEnvironmentMachines();
  const linked = useLinkedEnvironments(environmentId);
  const move = useAtomCommand(serverEnvironment.moveBot, { reportFailure: false });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const targets = [...linked.entries()].map(([id, label]) => ({ id, label }));
  const chosen = targets.find((target) => target.id === picked) ?? targets[0];

  const start = async (whenBusy?: BotMoveInput["whenBusy"]) => {
    if (chosen === undefined) return;
    setPending(true);
    const outcome = await move({
      environmentId,
      input: {
        id: bot.id,
        environmentId: chosen.id,
        ...(whenBusy === undefined ? {} : { whenBusy }),
      },
    });
    setPending(false);
    if (outcome._tag === "Failure") {
      if (isAtomCommandInterrupted(outcome)) return;
      if (isBotMoveBusyRefusal(squashAtomCommandFailure(outcome))) {
        setBusy(true);
        return;
      }
      onClose();
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not move ${{ name: bot.displayName }} to ${{ machine: chosen.label }}`,
          description: failureMessage(outcome),
        }),
      );
      return;
    }
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Move ${{ name: bot.displayName }} to another computer`}</DialogTitle>
          <DialogDescription>
            <T>
              Its memories, skills, workspace files (up to 50 MiB), main conversation and scheduled
              tasks move with it. Its other threads stay here, read-only. Tool permissions and the
              Telegram token stay too: set them again there. This copy becomes read-only.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {busy ? (
            <p className="text-sm">
              {gt`${{ name: bot.displayName }} is still replying. Wait for it to finish, or stop it now?`}
            </p>
          ) : targets.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              {gt`This computer has no linked computers.`}{" "}
              <Link to="/settings/connections" className="underline" onClick={onClose}>
                {gt`Link one in Settings`}
              </Link>
            </p>
          ) : (
            <RadioGroup
              aria-label={gt`Computer to run the bot`}
              value={chosen?.id ?? ""}
              onValueChange={(value) => setPicked(value as EnvironmentId)}
            >
              {targets.map((target) => (
                <label key={target.id} className="flex items-center gap-2.5 text-sm">
                  <Radio value={target.id} />
                  <EnvironmentMachineIcon
                    kind={machines.get(target.id) ?? "server"}
                    className="size-3.5 shrink-0"
                  />
                  <span className="truncate font-medium">
                    <Var>{target.label}</Var>
                  </span>
                </label>
              ))}
            </RadioGroup>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={pending} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          {busy ? (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => void start("wait")}
              >
                {pending ? <Spinner size="sm" /> : null}
                <T>Wait, then move</T>
              </Button>
              <Button size="sm" disabled={pending} onClick={() => void start("stop")}>
                <T>Stop it and move</T>
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              disabled={chosen === undefined || pending}
              onClick={() => void start()}
            >
              {pending ? <Spinner size="sm" /> : null}
              {chosen === undefined ? gt`Move bot` : gt`Move to ${{ machine: chosen.label }}`}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
