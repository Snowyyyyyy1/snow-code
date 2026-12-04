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
      {/* A phone header has no room for the name, so only screen readers get it there. */}
      <span className="max-sm:sr-only">{bot.displayName}</span>
    </SharedTooltipTrigger>
  );
}
