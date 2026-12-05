import { botSwitchBlockedByWork, threadBot } from "@t3tools/client-runtime/bots";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  botGroupIdFromThreadTags,
  type BotId,
  type EnvironmentId,
  privateBotExceedsRuntimeMode,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { BotMessageSquareIcon } from "lucide-react";

import { useEnvironmentBots, useThreadBotActivity } from "../../state/bots";
import { useThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { BotAvatar } from "../bots/BotAvatar";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/menu";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";

// Bot ids are UUIDs, so this never names one.
const NO_BOT = "none";

/** Picks the bot a server thread works as. Absent while the environment has no bots. */
export function ComposerBotPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly size: ComposerControlSize;
  readonly hidden: boolean;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const menuProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const bots = useEnvironmentBots(props.environmentId);
  const shell = useThreadShell(props.threadRef);
  const activity = useThreadBotActivity(props.threadRef);
  const setBot = useOrchestrationCommand(threadEnvironment.setBot, { reportFailure: false });
  if (bots === null || bots.length === 0 || shell === null) return null;
  // A group chat's members answer from their own threads; the chat itself has no bot.
  if (botGroupIdFromThreadTags(shell.source.tags) !== undefined) return null;
  const current = threadBot(bots, shell.source.tags);
  const blockedByWork = botSwitchBlockedByWork(shell);
  const choose = async (value: string) => {
    const botId = value === NO_BOT ? null : (value as BotId);
    if (botId === (current?.id ?? null)) return;
    const result = await setBot({
      environmentId: props.environmentId,
      input: { threadId: props.threadRef.threadId, botId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const chosen = bots.find((bot) => bot.id === botId);
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not change the bot`,
          description:
            chosen && privateBotExceedsRuntimeMode(chosen, shell.runtimeMode)
              ? gt`${{ name: chosen.displayName }} is private, and a private bot's threads don't run in full access. Switch this thread to Auto or lower first.`
              : error instanceof Error
                ? error.message
                : String(error),
        }),
      );
    }
  };
  const label = current ? gt`Bot: ${{ name: current.displayName }}` : gt`Pick a bot`;
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <ComposerControl
                  size={props.size}
                  disabled={props.disabled}
                  aria-label={label}
                  data-composer-bot-picker
                />
              }
            />
          }
        >
          {current ? (
            <>
              <BotAvatar
                avatar={current.avatar}
                displayName={current.displayName}
                source={{ environmentId: props.environmentId, botId: current.id }}
                activity={activity}
                size="xs"
              />
              <span data-composer-control-label className="max-w-28 truncate">
                {current.displayName}
              </span>
            </>
          ) : (
            <BotMessageSquareIcon aria-hidden />
          )}
        </TooltipTrigger>
        <TooltipPopup side="top">{label}</TooltipPopup>
      </Tooltip>
      <MenuPopup align="start" {...menuProps}>
        <MenuGroup>
          <MenuGroupLabel>
            <T>Work as</T>
          </MenuGroupLabel>
          <MenuRadioGroup
            value={current?.id ?? NO_BOT}
            onValueChange={(value) => void choose(value)}
          >
            <MenuRadioItem value={NO_BOT} disabled={blockedByWork} closeOnClick>
              <span className="text-muted-foreground">
                <T context="no bot for this thread">None</T>
              </span>
            </MenuRadioItem>
            {bots.map((bot) => (
              <MenuRadioItem key={bot.id} value={bot.id} disabled={blockedByWork} closeOnClick>
                <span className="flex min-w-0 items-center gap-2">
                  <BotAvatar
                    avatar={bot.avatar}
                    displayName={bot.displayName}
                    source={{ environmentId: props.environmentId, botId: bot.id }}
                    size="xs"
                  />
                  <span className="truncate">{bot.displayName}</span>
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
        {blockedByWork ? (
          <p className="max-w-64 px-2 py-1.5 text-muted-foreground text-xs" role="note">
            <T>Work is still running in this thread. You can change the bot when it finishes.</T>
          </p>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
