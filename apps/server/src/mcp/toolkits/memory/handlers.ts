import { type BotError, botIdFromThreadTags, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as BotMemoryStore from "../../../bots/BotMemoryStore.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { MemoryToolkit } from "./tools.ts";

// Read per call, not from the request scope, so a bot swapped mid-run never gets the old one's writes.
const callerBot = Effect.gen(function* () {
  const { caller } = yield* loadCaller();
  const botId = botIdFromThreadTags(caller?.tags);
  if (botId === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This thread has no bot, so it has no memories.",
    });
  }
  return botId;
});

const refused = (error: BotError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

export const layer = McpToolAccess.toLayer(MemoryToolkit, {
  memory_write: McpToolAccess.actsAsCaller((entry) =>
    Effect.gen(function* () {
      const memories = yield* BotMemoryStore.BotMemoryStore;
      const { created } = yield* memories
        .write(yield* callerBot, entry)
        .pipe(Effect.mapError(refused));
      return { type: entry.type, slug: entry.slug, created };
    }),
  ),
  memory_read: McpToolAccess.readsAsCaller((key) =>
    Effect.gen(function* () {
      const memories = yield* BotMemoryStore.BotMemoryStore;
      return yield* memories.read(yield* callerBot, key).pipe(Effect.mapError(refused));
    }),
  ),
  memory_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const memories = yield* BotMemoryStore.BotMemoryStore;
      const entries = yield* memories.list(yield* callerBot).pipe(Effect.mapError(refused));
      return {
        memories: entries.map(({ type, slug, name, description }) => ({
          type,
          slug,
          name,
          description,
        })),
      };
    }),
  ),
  memory_search: McpToolAccess.readsAsCaller(({ query }) =>
    Effect.gen(function* () {
      const memories = yield* BotMemoryStore.BotMemoryStore;
      const matches = yield* memories
        .search(yield* callerBot, query)
        .pipe(Effect.mapError(refused));
      return { matches };
    }),
  ),
  memory_delete: McpToolAccess.actsAsCaller((key) =>
    Effect.gen(function* () {
      const memories = yield* BotMemoryStore.BotMemoryStore;
      yield* memories.delete(yield* callerBot, key).pipe(Effect.mapError(refused));
      return { type: key.type, slug: key.slug };
    }),
  ),
});
