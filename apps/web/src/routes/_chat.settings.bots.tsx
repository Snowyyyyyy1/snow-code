import { BotId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { BotsSettings } from "../components/settings/BotsSettings";

function BotsSettingsRoute() {
  const { botId } = Route.useSearch();
  return <BotsSettings initialEditBotId={botId === undefined ? undefined : BotId.make(botId)} />;
}

export const Route = createFileRoute("/_chat/settings/bots")({
  validateSearch: (search: Record<string, unknown>): { readonly botId?: string | undefined } => ({
    botId:
      typeof search.botId === "string" && search.botId.trim().length > 0
        ? search.botId.trim()
        : undefined,
  }),
  component: BotsSettingsRoute,
});
