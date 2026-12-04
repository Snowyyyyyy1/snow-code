import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { useEnvironmentBots, useThreadBotStatus } from "../../state/bots";
import { BotAvatar } from "./BotAvatar";

// Fits inside the 44pt working row without growing it.
const WORKING_AVATAR_SIZE = 40;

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
      size={WORKING_AVATAR_SIZE}
    />
  );
}
