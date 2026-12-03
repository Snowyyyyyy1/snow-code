import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useThreadBot } from "../../state/bots";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotAvatar } from "./BotAvatar";

/** The bot a thread works as, beside its title. Renders nothing for an untagged thread. */
export function ThreadBotBadge({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const bot = useThreadBot(threadRef);
  if (bot === null) return null;
  return (
    <SharedTooltipTrigger
      render={<Badge variant="outline" size="sm" />}
      label={gt`This thread works as ${{ name: bot.displayName }}: its persona, rules and memory go with each turn.`}
    >
      <BotAvatar avatar={bot.avatar} displayName={bot.displayName} size="xs" />
      {bot.displayName}
    </SharedTooltipTrigger>
  );
}
