import {
  type Bot,
  type BotId,
  botIdFromThreadTags,
  botOwnerIdFromThreadTags,
  dispatchedBotIdFromThreadTags,
  isRuntimeModeAbove,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadShell,
  PRIVATE_BOT_MAX_RUNTIME_MODE,
  type RuntimeMode,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as BotStore from "./BotStore.ts";

// This hides threads from T3's tools only. Any agent with a shell can read the state database and
// every bot's directory, and `auto` still reads outside the workspace (Codex's workspace-write
// sandbox does). Keeping a private bot out of full access limits what that bot runs; it does not
// stop another bot's shell from reading the private bot's data.

const NONE: ReadonlySet<BotId> = new Set();

/**
 * The bots whose threads a thread tagged `callerTags` may not see: every private bot but its
 * own. A caller with no bot sees everything, since the user owns every bot.
 */
export function hiddenBots(
  bots: ReadonlyArray<Pick<Bot, "id" | "private">>,
  callerTags: ReadonlyArray<string> | undefined,
): ReadonlySet<BotId> {
  const own = botOwnerIdFromThreadTags(callerTags);
  if (own === undefined) return NONE;
  return new Set(bots.flatMap((bot) => (bot.private && bot.id !== own ? [bot.id] : [])));
}

export function isHiddenThread(
  hidden: ReadonlySet<BotId>,
  tags: ReadonlyArray<string> | undefined,
): boolean {
  if (hidden.size === 0) return false;
  const botId = botIdFromThreadTags(tags);
  if (botId !== undefined && hidden.has(botId)) return true;
  const dispatchedBotId = dispatchedBotIdFromThreadTags(tags);
  return dispatchedBotId !== undefined && hidden.has(dispatchedBotId);
}

/** A scheduled task hides with the bot that owns it and with the thread it is bound to. */
export const isHiddenScheduledTask = <E>(
  hidden: ReadonlySet<BotId>,
  task: Pick<ScheduledTask, "botId" | "threadId">,
  readTags: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string> | undefined, E>,
): Effect.Effect<boolean, E> =>
  hidden.size === 0
    ? Effect.succeed(false)
    : task.botId !== undefined && hidden.has(task.botId)
      ? Effect.succeed(true)
      : task.threadId === null
        ? Effect.succeed(false)
        : readTags(task.threadId).pipe(Effect.map((tags) => isHiddenThread(hidden, tags)));

/** Skips the store for a caller with no bot, which is every one of the user's own threads. */
export const hiddenBotsFor = (
  store: BotStore.BotStore["Service"],
  callerTags: ReadonlyArray<string> | undefined,
): Effect.Effect<ReadonlySet<BotId>> =>
  botOwnerIdFromThreadTags(callerTags) === undefined
    ? Effect.succeed(NONE)
    : store.list.pipe(Effect.map((bots) => hiddenBots(bots, callerTags)));

/** The mode a new thread tagged `tags` starts in: a private bot's never starts above auto. */
export function launchRuntimeMode(
  bots: ReadonlyArray<Pick<Bot, "id" | "private">>,
  tags: ReadonlyArray<string> | undefined,
  requested: RuntimeMode,
): RuntimeMode {
  const botId = botOwnerIdFromThreadTags(tags);
  const isPrivate = botId !== undefined && bots.some((bot) => bot.id === botId && bot.private);
  return isPrivate && isRuntimeModeAbove(requested, PRIVATE_BOT_MAX_RUNTIME_MODE)
    ? PRIVATE_BOT_MAX_RUNTIME_MODE
    : requested;
}

export const launchRuntimeModeFor = (
  store: BotStore.BotStore["Service"],
  tags: ReadonlyArray<string> | undefined,
  requested: RuntimeMode,
): Effect.Effect<RuntimeMode> =>
  botOwnerIdFromThreadTags(tags) === undefined ||
  !isRuntimeModeAbove(requested, PRIVATE_BOT_MAX_RUNTIME_MODE)
    ? Effect.succeed(requested)
    : store.list.pipe(Effect.map((bots) => launchRuntimeMode(bots, tags, requested)));

export class PrivateBotFullAccessError extends Schema.TaggedError<PrivateBotFullAccessError>()(
  "PrivateBotFullAccessError",
  { botName: Schema.String },
) {
  override get message(): string {
    return `${this.botName} is private, and a private bot's threads do not run in full access. Use Auto or lower for this thread.`;
  }
}

/**
 * Refuses a user command that would leave a private bot's thread in full access. Refused rather
 * than downgraded: the user picked both the mode and the bot, and one command cannot change the
 * other. Launches through ThreadLaunchService are clamped instead, since nobody is there to ask.
 */
export const refusePrivateBotFullAccess = Effect.fn("PrivateBots.refusePrivateBotFullAccess")(
  function* <E>(
    store: BotStore.BotStore["Service"],
    readShell: (
      threadId: ThreadId,
    ) => Effect.Effect<Pick<OrchestrationV2ThreadShell, "tags" | "runtimeMode"> | null, E>,
    command: OrchestrationV2Command,
  ) {
    const result =
      command.type === "thread.create"
        ? { botId: botOwnerIdFromThreadTags(command.tags), runtimeMode: command.runtimeMode }
        : command.type === "thread.bot.set" && command.botId !== null
          ? {
              botId: command.botId,
              runtimeMode: (yield* readShell(command.threadId))?.runtimeMode,
            }
          : command.type === "thread.runtime-mode.set" &&
              isRuntimeModeAbove(command.runtimeMode, PRIVATE_BOT_MAX_RUNTIME_MODE)
            ? {
                botId: botOwnerIdFromThreadTags((yield* readShell(command.threadId))?.tags),
                runtimeMode: command.runtimeMode,
              }
            : null;
    if (
      result?.botId === undefined ||
      result.runtimeMode === undefined ||
      !isRuntimeModeAbove(result.runtimeMode, PRIVATE_BOT_MAX_RUNTIME_MODE)
    ) {
      return;
    }
    const bot = yield* store.get(result.botId).pipe(Effect.orElseSucceed(() => null));
    if (bot?.private === true) {
      return yield* new PrivateBotFullAccessError({ botName: bot.displayName });
    }
  },
);
