import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ForwardCompatibleArray,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { Bot, BotId } from "./bots.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestratorMcpImportedMessage } from "./orchestratorMcp.ts";
import { ProviderInteractionMode } from "./providerPolicy.ts";
import { ScheduledTaskSchedule, ScheduledTaskThreadMode } from "./scheduledTask.ts";

/** One of the bot's scheduled tasks, as it runs on whichever environment runs the bot. */
export const BotMovedTask = Schema.Struct({
  id: ScheduledTaskId,
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  schedule: ScheduledTaskSchedule,
  threadMode: Schema.optionalKey(ScheduledTaskThreadMode),
  modelSelection: ModelSelection,
  interactionMode: ProviderInteractionMode,
});
export type BotMovedTask = typeof BotMovedTask.Type;

/** The receiving half of a bot's move: what `t3_bot_import` takes from a linked environment. */
export const BotArrivalInput = Schema.Struct({
  moveId: TrimmedNonEmptyString,
  source: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
  }),
  /** Without `mainThreadId`, `home` and `toolPermissions`: those belong to the environment. */
  bot: Bot,
  /** The bot's folder, packed and uploaded with `t3_attachment_prepare_upload`. */
  bundle: Schema.Struct({
    attachmentId: TrimmedNonEmptyString,
    sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  }),
  messages: Schema.Array(OrchestratorMcpImportedMessage).check(Schema.isMaxLength(2_000)),
  tasks: Schema.Array(BotMovedTask).check(Schema.isMaxLength(500)),
});
export type BotArrivalInput = typeof BotArrivalInput.Type;

export const BotArrivalResult = Schema.Struct({
  botId: BotId,
  mainThreadId: ThreadId,
  /** What the user should know about the arrival, such as a primary bot already there. */
  notices: ForwardCompatibleArray(Schema.String),
});
export type BotArrivalResult = typeof BotArrivalResult.Type;

// A bot's move marks its main thread with the move's id as the handoff id, so the thread's own
// handoff machinery leaves that move to the bot's.
const BOT_MOVE_ID_PREFIX = "bot-move-";
export const botMoveId = (uuid: string): string => `${BOT_MOVE_ID_PREFIX}${uuid}`;
export const isBotMoveId = (handoffId: string): boolean => handoffId.startsWith(BOT_MOVE_ID_PREFIX);
