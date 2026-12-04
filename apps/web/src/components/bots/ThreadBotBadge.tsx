import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useThreadBot, useThreadBotActivity } from "../../state/bots";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotAvatar } from "./BotAvatar";

/** The bot a thread works as, beside its title. Renders nothing for an untagged thread. */
export function ThreadBotBadge({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const bot = useThreadBot(threadRef);
  const activity = useThreadBotActivity(threadRef);
  if (bot === null) return null;
  return (
    <SharedTooltipTrigger
      render={<Badge variant="outline" size="sm" />}
      label={gt`This thread works as ${{ name: bot.displayName }}: its persona, rules and memory go with each turn.`}
    >
      <BotAvatar
        avatar={bot.avatar}
        displayName={bot.displayName}
        source={{ environmentId: threadRef.environmentId, botId: bot.id }}
        activity={activity}
        size="xs"
      />
      {bot.displayName}
    </SharedTooltipTrigger>
  );
}

/** The bot at work, beside its thread's working row: the one place large enough for a character to move. */
export function ThreadBotWorkingAvatar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const bot = useThreadBot(threadRef);
  const activity = useThreadBotActivity(threadRef);
  if (bot === null) return null;
  return (
    // The negative margin keeps the row's height whether or not a bot works in it.
    <span className="-my-1 flex self-center">
      <BotAvatar
        avatar={bot.avatar}
        displayName={bot.displayName}
        source={{ environmentId: threadRef.environmentId, botId: bot.id }}
        activity={activity}
        size="md"
      />
    </span>
  );
}
