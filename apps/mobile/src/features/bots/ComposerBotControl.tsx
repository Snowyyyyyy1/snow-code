import { botThreadActivity } from "@t3tools/client-runtime/bot-activity";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { botLabel, botSwitchBlockedByWork, threadBot } from "@t3tools/client-runtime/bots";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  botGroupIdFromThreadTags,
  type BotId,
  type EnvironmentId,
  privateBotExceedsRuntimeMode,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import { ComposerInlineControl } from "../../components/ComposerToolbar";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useEnvironmentBots, useThreadLiveBotActivity } from "../../state/bots";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotAvatar, botAvatarStateLabel } from "./BotAvatar";

// Bot ids are UUIDs, so this never names one.
const NO_BOT = "none";

/** Picks the bot a thread works as. Absent while the environment has no bots. */
export function ComposerBotControl(props: {
  readonly environmentId: EnvironmentId;
  readonly thread: Pick<
    EnvironmentThreadShell,
    | "id"
    | "source"
    | "runtime"
    | "runtimeMode"
    | "pendingBackgroundTasks"
    | "latestRun"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
  >;
  readonly size: "regular" | "large";
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const bots = useEnvironmentBots(props.environmentId);
  const setBot = useAtomCommand(threadEnvironment.setBot, { reportFailure: false });
  const live = useThreadLiveBotActivity({
    environmentId: props.environmentId,
    threadId: props.thread.id,
  });
  if (bots === null || bots.length === 0) return null;
  // A group chat's members answer from their own threads; the chat itself has no bot.
  if (botGroupIdFromThreadTags(props.thread.source.tags) !== undefined) return null;
  const current = threadBot(bots, props.thread.source.tags);
  // The server refuses a switch while work runs, because it reopens the thread's session.
  const blockedByWork = botSwitchBlockedByWork(props.thread);
  const blockedHint = gt`Work is still running in this thread. You can change the bot when it finishes.`;
  const choose = async (value: string) => {
    if (blockedByWork) return;
    const botId = value === NO_BOT ? null : (value as BotId);
    if (botId === (current?.id ?? null)) return;
    const result = await setBot({
      environmentId: props.environmentId,
      input: { threadId: props.thread.id, botId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const chosen = bots.find((bot) => bot.id === botId);
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not change the bot`,
        chosen && privateBotExceedsRuntimeMode(chosen, props.thread.runtimeMode)
          ? gt`${{ name: chosen.displayName }} is private, and a private bot's threads don't run in full access. Switch this thread to Auto or lower first.`
          : error instanceof Error
            ? error.message
            : String(error),
      );
    }
  };
  const label = current ? gt`Bot: ${{ name: current.displayName }}` : gt`Pick a bot`;
  const activity = botThreadActivity(props.thread, live);
  const status = current ? botAvatarStateLabel(gt, activity) : null;
  return (
    <Menu
      accessibilityLabel={label}
      title={blockedByWork ? blockedHint : gt`Work as`}
      actions={[
        {
          id: NO_BOT,
          title: gt({ context: "no bot for this thread" })`None`,
          state: current === null ? "on" : undefined,
          attributes: { disabled: blockedByWork },
        },
        ...bots.map((bot) => ({
          id: bot.id,
          title: botLabel(bot),
          state: bot.id === current?.id ? ("on" as const) : undefined,
          attributes: { disabled: blockedByWork },
        })),
      ]}
      onPressAction={({ nativeEvent }) => void choose(nativeEvent.event)}
    >
      <ComposerInlineControl
        size={props.size}
        disabled={props.disabled}
        accessibilityLabel={status === null ? label : `${label}, ${status}`}
        accessibilityHint={blockedByWork ? blockedHint : undefined}
        icon={current ? undefined : "person.crop.circle"}
        renderIcon={
          current
            ? (size) => (
                <BotAvatar
                  avatar={current.avatar}
                  displayName={current.displayName}
                  environmentId={props.environmentId}
                  botId={current.id}
                  activity={activity}
                  size={size}
                />
              )
            : undefined
        }
        label={label}
        iconOnly
      />
    </Menu>
  );
}
