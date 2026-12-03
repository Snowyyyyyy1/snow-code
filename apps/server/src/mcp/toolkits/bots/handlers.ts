import {
  type BotError,
  botIdFromThreadTags,
  isRuntimeModeAbove,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as BotService from "../../../bots/BotService.ts";
import { saveBotSkill } from "../../../bots/BotSkills.ts";
import * as BotStore from "../../../bots/BotStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { BotsToolkit } from "./tools.ts";

const refused = (error: BotError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

export const layer = McpToolAccess.toLayer(BotsToolkit, {
  bot_create: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, limits } = yield* loadCaller();
      // The new bot's main thread runs in this mode, which a narrower caller cannot grant.
      if (isRuntimeModeAbove(BotService.BOT_MAIN_THREAD_RUNTIME_MODE, limits.runtimeMode)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `A bot's main thread runs in ${BotService.BOT_MAIN_THREAD_RUNTIME_MODE} mode, and this thread is limited to ${limits.runtimeMode}. Ask the user to create the bot.`,
        });
      }
      const bots = yield* BotService.BotService;
      const bot = yield* bots.create(input).pipe(Effect.mapError(refused));
      if (bot.mainThreadId === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The bot was created without a main thread.",
        });
      }
      return {
        id: bot.id,
        displayName: bot.displayName,
        mainThreadId: bot.mainThreadId,
        link: McpInvocationContext.threadLinkFor(scope, bot.mainThreadId, bot.displayName),
      };
    }),
  ),
  bot_save_skill: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      // Read per call, so a bot swapped mid-run never gets the old one's skills.
      const { caller } = yield* loadCaller();
      const botId = botIdFromThreadTags(caller?.tags);
      if (botId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This thread has no bot, so it has no skills.",
        });
      }
      const bots = yield* BotStore.BotStore;
      yield* bots.get(botId).pipe(Effect.mapError(refused));
      return yield* saveBotSkill(botId, input).pipe(Effect.mapError(refused));
    }),
  ),
});
