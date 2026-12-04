import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { useEnvironmentBots, useThreadBotStatus } from "../../state/bots";
import { BotAvatar } from "./BotAvatar";
import { BOT_CHARACTER_MARK_MAX_SIZE } from "./botAvatarState";

/** The bot at work, beside its thread's working row: the one place large enough for a character to move. */
export function ThreadBotWorkingAvatar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const status = useThreadBotStatus(scopeThreadRef(props.environmentId, props.threadId));
  const bots = useEnvironmentBots(status === null ? null : props.environmentId);
  const bot =
    status === null ? undefined : bots?.find((candidate) => candidate.id === status.botId);
  if (status === null || bot === undefined) return null;
  return (
    <BotAvatar
      avatar={bot.avatar}
      displayName={bot.displayName}
      environmentId={props.environmentId}
      botId={bot.id}
      activity={status.activity}
      size={BOT_CHARACTER_MARK_MAX_SIZE}
    />
  );
}
