import { type BotId, CommandId, type ScheduledTask } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotRecall from "./BotRecall.ts";

/** Hourly; the gate skips every hour the owner said nothing new or is still talking. */
export const REVIEW_TASK_CRON = "23 * * * *";
const REVIEW_MAX_CHANGES_PER_RUN = 5;
/** How long the owner's last message must stand before a review reads the conversation. */
const REVIEW_AFTER_PAUSE = Duration.minutes(10);
/** How far back a bot's first review reads. */
const FIRST_REVIEW_LOOKBACK = Duration.days(1);

/** Written by the bot's first review task, so a task the user deleted is not created again. */
export const REVIEW_TASK_MARKER_FILE = "memory-review-task";
const REVIEW_STATE_FILE = "memory-review.json";

export const REVIEW_TASK_PROMPT = [
  "Memory review. Keep your memory entries in step with what the owner told you in the window below. Never change your persona or long-term rules.",
  "1. recall with no query and `from` at the window's start lists the threads with new messages; read the owner's messages in each with recall `threadId`.",
  "2. Save what will matter in later conversations: the owner's preferences and corrections, decisions about their projects, and where things live. memory_search first, and update an entry that covers the same thing instead of adding one.",
  "3. Fix or delete entries that what the owner said contradicts.",
  "4. Do not save a log of work, anything recall finds again by itself, or a passing remark.",
  `Make at most ${REVIEW_MAX_CHANGES_PER_RUN} changes (writes plus deletes). Then call bot_end_quietly, and end with one line: what you changed, or nothing.`,
].join("\n");

/** The key the bot's review task is saved under, so it is created at most once per bot. */
export const reviewTaskCommandId = (botId: BotId) => CommandId.make(`bot-memory-review:${botId}`);

export const reviewTaskId = (botId: BotId) =>
  ScheduledTaskService.scheduledTaskIdForCommand(reviewTaskCommandId(botId));

const isReviewTask = (
  task: Pick<ScheduledTask, "id" | "botId">,
): task is { botId: BotId } & Pick<ScheduledTask, "id"> =>
  task.botId !== undefined && task.id === reviewTaskId(task.botId);

const ReviewState = Schema.fromJsonString(Schema.Struct({ reviewedThrough: Schema.String }));
const decodeReviewState = Schema.decodeUnknownOption(ReviewState);
const encodeReviewState = Schema.encodeSync(ReviewState);

/**
 * The review task's part of the run gate. A review runs once the owner wrote something since the
 * last one and then paused; its prompt names the window, and a completed run moves the window on.
 */
export const makeRunGate = Effect.gen(function* () {
  const { botsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recall = yield* BotRecall.BotRecall;
  // The end of the window each running review was given, by bot.
  const windowEnds = yield* Ref.make<ReadonlyMap<BotId, string>>(new Map());

  const statePath = (botId: BotId) => path.join(botsDir, botId, REVIEW_STATE_FILE);
  const reviewedThrough = (botId: BotId) =>
    fs.readFileString(statePath(botId)).pipe(
      Effect.map((text) => decodeReviewState(text)),
      Effect.map((state) => (state._tag === "Some" ? state.value.reviewedThrough : null)),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );

  const skipReason: ScheduledTaskService.ScheduledTaskRunGate["Service"]["skipReason"] = Effect.fn(
    "BotMemoryReview.skipReason",
  )(
    function* (task) {
      if (!isReviewTask(task)) return null;
      const latest = yield* recall.latestOwnerMessageAt(task.botId);
      if (latest === null) return "The owner has not written to this bot yet.";
      const reviewed = yield* reviewedThrough(task.botId);
      if (reviewed !== null && latest <= reviewed) {
        return "The owner wrote nothing new since the last review.";
      }
      const pauseEnds = DateTime.addDuration(DateTime.makeUnsafe(latest), REVIEW_AFTER_PAUSE);
      return DateTime.isLessThan(yield* DateTime.now, pauseEnds)
        ? "The owner is still talking; the review waits for a pause."
        : null;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("could not check a bot's memory review, running it", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  const prompt: ScheduledTaskService.ScheduledTaskRunGate["Service"]["prompt"] = Effect.fn(
    "BotMemoryReview.prompt",
  )(function* (task) {
    if (!isReviewTask(task)) return task.prompt;
    const now = yield* DateTime.now;
    const start = yield* reviewedThrough(task.botId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("could not read a bot's memory review window", { cause }).pipe(
          Effect.as(null),
        ),
      ),
    );
    const end = DateTime.formatIso(now);
    yield* Ref.update(windowEnds, (ends) => new Map(ends).set(task.botId, end));
    const from = start ?? DateTime.formatIso(DateTime.subtractDuration(now, FIRST_REVIEW_LOOKBACK));
    return `${task.prompt}\n\nWindow: from ${from} to ${end} (UTC).`;
  });

  const runSucceeded: ScheduledTaskService.ScheduledTaskRunGate["Service"]["runSucceeded"] =
    Effect.fn("BotMemoryReview.runSucceeded")(
      function* (task) {
        if (!isReviewTask(task)) return;
        const end = (yield* Ref.get(windowEnds)).get(task.botId);
        if (end === undefined) return;
        yield* writeFileStringAtomically({
          filePath: statePath(task.botId),
          contents: encodeReviewState({ reviewedThrough: end }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("could not record a bot's memory review", { cause }),
      ),
    );

  return { skipReason, prompt, runSucceeded };
});
