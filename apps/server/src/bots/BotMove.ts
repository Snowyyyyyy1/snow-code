import {
  type Bot,
  type BotArrivalInput,
  type BotArrivalResult,
  type BotHomeElsewhere,
  BotId,
  type BotMoveInput,
  type BotMovedTask,
  BotError,
  BotMoveError,
  botMoveId,
  botRunsHere,
  type EnvironmentId,
  type OrchestrationV2LinkOrigin,
  type OrchestratorMcpImportedMessage,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScheduledTask,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
} from "../attachmentStore.ts";
import { deletePendingAttachment } from "../assets/AttachmentUpload.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as BotBundle from "./BotBundle.ts";
import * as BotStore from "./BotStore.ts";

/** How long a move waits for the bot's turn to end, or to stop, before it gives up. */
const BUSY_WAIT = Duration.minutes(4);
const STOP_WAIT = Duration.seconds(30);
const BUSY_POLL = Duration.seconds(2);
/** A move whose import answer was lost asks again this often until it settles. */
const RETRY_EVERY = Duration.seconds(30);
// Moves keep their staging and the copy they replaced here, beside the bots but never one.
const MOVES_DIR = ".moves";
/** What an arrival wrote down in its move's folder, so a sweep knows what it left. */
const ARRIVAL_FILE = "arrival.json";
const MoveArrival = Schema.fromJsonString(
  Schema.Struct({
    botId: BotId,
    /** The main thread the arrival imported, before anything else could stop it. */
    threadId: ThreadId,
    startedAt: Schema.String,
    /** Absent while the arrival has not finished. */
    arrivedAt: Schema.optionalKey(Schema.String),
  }),
);
const encodeMoveArrival = Schema.encodeEffect(MoveArrival);
const decodeMoveArrival = Schema.decodeEffect(MoveArrival);
/** The copy an arrival replaced is kept this long, and only the newest one per bot. */
const KEEP_PREVIOUS = Duration.days(7);
const SWEEP_EVERY = Duration.hours(1);
/** A bot's bundle uploads under this extension, so its leftovers are known by name. */
export const BOT_BUNDLE_EXTENSION = "t3bot";

/** The other environment's answer to an import, when it did not take the bot. */
export class BotArrivalFailure extends Schema.TaggedError<BotArrivalFailure>()(
  "BotArrivalFailure",
  {
    /** The answer was lost: the bot may have landed there. */
    uncertain: Schema.Boolean,
    reason: Schema.Literals(["offline", "outdated", "conflict", "too_large", "failed"]),
    message: Schema.String,
  },
) {}

/** The link to the environment a bot moves to. */
export class BotMovePeer extends Context.Service<
  BotMovePeer,
  {
    /** This environment, as the one a bot moves from. */
    readonly here: Effect.Effect<EnvironmentId>;
    /** The linked environment's label; fails when it is not linked, answering, or new enough. */
    readonly reach: (environmentId: EnvironmentId) => Effect.Effect<string, BotMoveError>;
    /** Uploads the bundle and asks the environment to take the bot. Retried calls are safe. */
    readonly send: (input: {
      readonly environmentId: EnvironmentId;
      /** The bot's main thread here, which the link's calls act for. */
      readonly via: ThreadId;
      readonly bundle: Uint8Array;
      readonly arrival: Omit<BotArrivalInput, "bundle"> & { readonly sha256: string };
    }) => Effect.Effect<BotArrivalResult, BotArrivalFailure>;
  }
>()("t3/bots/BotMove/BotMovePeer") {}

/** The environment's threads and tasks, as a bot's move reads and changes them. */
export class BotMoveHost extends Context.Service<
  BotMoveHost,
  {
    /** The bot's threads with a turn running or queued. */
    readonly busyThreads: (botId: BotId) => Effect.Effect<ReadonlyArray<ThreadId>>;
    readonly stopTurns: (botId: BotId) => Effect.Effect<void>;
    readonly conversation: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<OrchestratorMcpImportedMessage>, BotError>;
    /**
     * The bot's threads' side of the move: each takes no turns and holds its queue, and `moved`
     * points the main thread at its continuation there. The rest stay held until the bot is back.
     */
    readonly markThreads: (
      input: {
        readonly botId: BotId;
        readonly mainThreadId: ThreadId;
        readonly home: BotHomeElsewhere;
      } & (
        | { readonly state: "moving" }
        | { readonly state: "moved"; readonly destinationThreadId: ThreadId }
      ),
    ) => Effect.Effect<void, BotError>;
    /** The bot runs here: its threads a move held take turns again, queued ones first. */
    readonly releaseThreads: (botId: BotId) => Effect.Effect<void, BotError>;
    readonly tasks: (botId: BotId) => Effect.Effect<ReadonlyArray<ScheduledTask>>;
    readonly pauseTasks: (tasks: ReadonlyArray<ScheduledTask>) => Effect.Effect<void>;
    /** The bot's main thread here, from the conversation it brought. Retries return the same. */
    readonly importMainThread: (input: {
      readonly bot: Bot;
      readonly moveId: string;
      readonly source: BotArrivalInput["source"];
      readonly messages: ReadonlyArray<OrchestratorMcpImportedMessage>;
      readonly workspacePath: string;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
      readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
    }) => Effect.Effect<ThreadId, BotError>;
    /** Deletes a main thread an arrival imported and never finished. */
    readonly dropThread: (threadId: ThreadId) => Effect.Effect<void>;
    /** Saves the bot's tasks here; returns a notice for each that could not be. */
    readonly createTasks: (input: {
      readonly bot: Bot;
      readonly tasks: ReadonlyArray<BotMovedTask>;
      readonly workspacePath: string;
      readonly runtimeMode: RuntimeMode;
    }) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("t3/bots/BotMove/BotMoveHost") {}

export interface BotArrivalCaller {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
}

/**
 * Moves a bot, with its files and main conversation, to a linked environment, and takes one in.
 * At most one copy takes writes: the one here stops before anything is sent, runs again if the
 * other side refused, and keeps only a read-only record once the other side has the bot.
 */
export class BotMove extends Context.Service<
  BotMove,
  {
    /** Returns the bot as it stands: moved, or still moving when the answer was lost. */
    readonly move: (input: BotMoveInput) => Effect.Effect<Bot, BotMoveError | BotError>;
    /** Gives up a move stuck on an unreachable environment; the bot runs here again. */
    readonly keepHere: (id: BotId) => Effect.Effect<Bot, BotError>;
    /** The receiving half, for `t3_bot_import`. */
    readonly arrive: (
      input: BotArrivalInput,
      bundle: Uint8Array,
      caller: BotArrivalCaller,
    ) => Effect.Effect<BotArrivalResult, BotMoveError>;
    /** Resumes moves a restart cut short or whose answer was lost, until each settles. */
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/bots/BotMove") {}

// Every task moves, as it was switched on or off: memory upkeep (the bot's folder carries the
// markers that say it exists) and webhooks (they answer at the new computer's address).
const portableTask = (task: ScheduledTask): BotMovedTask => ({
  id: task.id,
  title: task.title,
  prompt: task.prompt,
  enabled: task.enabled,
  schedule: task.schedule,
  ...(task.threadMode === undefined ? {} : { threadMode: task.threadMode }),
  modelSelection: task.modelSelection,
  interactionMode: task.interactionMode,
});

const make = Effect.gen(function* () {
  const store = yield* BotStore.BotStore;
  const peer = yield* BotMovePeer;
  const host = yield* BotMoveHost;
  const config = yield* ServerConfig.ServerConfig;
  const { botsDir } = config;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | Digest.Digest>();
  // Moves are rare; one at a time keeps a lost answer, a retry and "keep here" from interleaving.
  const lock = yield* Semaphore.make(1);

  const now = Effect.map(DateTime.now, DateTime.formatIso);
  const fail = (reason: BotMoveError["reason"], message: string, botId?: BotId) =>
    new BotMoveError({ reason, message, ...(botId === undefined ? {} : { botId }) });
  const fromBotError = (error: BotError) => fail("failed", error.message, error.botId);

  const idle = (botId: BotId) => Effect.map(host.busyThreads(botId), (busy) => busy.length === 0);

  /** Whether the bot's turns all end within `limit`. */
  const idleWithin = Effect.fn("BotMove.idleWithin")(function* (
    botId: BotId,
    limit: Duration.Duration,
  ) {
    const untilIdle = Effect.gen(function* () {
      while (!(yield* idle(botId))) yield* Effect.sleep(BUSY_POLL);
    });
    return yield* untilIdle.pipe(
      Effect.timeoutOption(limit),
      Effect.map((done) => done._tag === "Some"),
    );
  });

  const clearMove = Effect.fn("BotMove.clearMove")(function* (bot: Bot) {
    if (bot.home?.state !== "moving") return bot;
    yield* host.releaseThreads(bot.id);
    return yield* store.setHome(bot.id, null);
  });

  // Back here, the threads it left held when it moved away run again; the arrival stands anyway.
  const releaseHeld = (botId: BotId) =>
    host.releaseThreads(botId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("a returning bot's threads stayed held", {
          botId,
          reason: error.message,
        }),
      ),
    );

  /** Sends a moving bot. A first send's refusal runs it here again; anything else leaves it moving. */
  const depart = Effect.fn("BotMove.depart")(function* (botId: BotId) {
    const bot = yield* store.get(botId).pipe(Effect.mapError(fromBotError));
    const home = bot.home;
    if (home?.state !== "moving" || bot.mainThreadId === null) return bot;
    const mainThreadId = bot.mainThreadId;
    // Once a send may have landed, no later failure runs the bot here again: it says nothing
    // about that send. The move retries until it settles, or the user keeps the bot here.
    const refused = (reason: BotMoveError["reason"], message: string) =>
      home.confirmingImport === true
        ? store
            .setHome(botId, { ...home, lastError: message, lastErrorReason: reason })
            .pipe(Effect.mapError(fromBotError))
        : clearMove(bot).pipe(
            Effect.mapError(fromBotError),
            Effect.andThen(Effect.fail(fail(reason, message, botId))),
          );
    const packed = yield* Effect.result(
      BotBundle.pack(path.join(botsDir, botId)).pipe(Effect.provide(services)),
    );
    if (packed._tag === "Failure") {
      return yield* refused(
        packed.failure.reason === "too_large" ? "too_large" : "failed",
        packed.failure.message,
      );
    }
    const conversation = yield* Effect.result(host.conversation(mainThreadId));
    if (conversation._tag === "Failure") {
      return yield* refused("failed", conversation.failure.message);
    }
    const messages = conversation.success;
    const tasks = yield* host.tasks(botId);
    const { home: _home, toolPermissions: _permissions, ...portable } = bot;
    const arrival = {
      moveId: home.moveId,
      source: { environmentId: yield* peer.here, threadId: mainThreadId },
      bot: { ...portable, toolPermissions: {}, mainThreadId: null },
      messages,
      tasks: tasks.map(portableTask),
      sha256: yield* BotBundle.sha256Hex(packed.success).pipe(Effect.provide(services)),
    };
    // Recorded before sending, so a restart knows the other side may have the bot.
    const {
      lastError: _lastError,
      lastErrorReason: _lastErrorReason,
      ...sending
    } = { ...home, confirmingImport: true };
    if (home.confirmingImport !== true) {
      yield* store.setHome(botId, sending).pipe(Effect.mapError(fromBotError));
    }
    const sent = yield* Effect.result(
      peer.send({
        environmentId: home.environmentId,
        via: mainThreadId,
        bundle: packed.success,
        arrival,
      }),
    );
    if (sent._tag === "Failure") {
      if (!sent.failure.uncertain) return yield* refused(sent.failure.reason, sent.failure.message);
      return yield* store
        .setHome(botId, {
          ...sending,
          lastError: sent.failure.message,
          lastErrorReason: sent.failure.reason,
        })
        .pipe(Effect.mapError(fromBotError));
    }
    yield* host.pauseTasks(tasks);
    const {
      confirmingImport: _confirming,
      lastError: _error,
      lastErrorReason: _reason,
      ...moved
    } = home;
    const record: BotHomeElsewhere = { ...moved, state: "moved", since: yield* now };
    yield* host
      .markThreads({
        botId,
        mainThreadId,
        home: record,
        state: "moved",
        destinationThreadId: sent.success.mainThreadId,
      })
      .pipe(Effect.mapError(fromBotError));
    return yield* store.setHome(botId, record).pipe(Effect.mapError(fromBotError));
  });

  const move: BotMove["Service"]["move"] = Effect.fn("BotMove.move")(function* (input) {
    const bot = yield* store.get(input.id);
    if (!botRunsHere(bot)) {
      return yield* fail(
        "not_here",
        bot.home?.state === "moving"
          ? `${bot.displayName} is already moving to ${bot.home.label}.`
          : `${bot.displayName} runs on ${bot.home?.label ?? "another computer"}. Move it from there.`,
        bot.id,
      );
    }
    const mainThreadId = bot.mainThreadId;
    if (mainThreadId === null) {
      return yield* fail("failed", `${bot.displayName} has no main thread to move yet.`, bot.id);
    }
    const label = yield* peer.reach(input.environmentId);
    const busy = () =>
      fail(
        "busy",
        `${bot.displayName} is still replying. Wait for it to finish, or stop it, then move it.`,
        bot.id,
      );
    // Stopping waits until the bot's threads take no turns: a queued message would start next.
    const ready =
      input.whenBusy === "stop"
        ? true
        : input.whenBusy === "wait"
          ? yield* idleWithin(bot.id, BUSY_WAIT)
          : yield* idle(bot.id);
    if (!ready) return yield* busy();
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const home: BotHomeElsewhere = {
          state: "moving",
          moveId: botMoveId(yield* random.uuidV4()),
          environmentId: input.environmentId,
          label,
          since: yield* now,
        };
        // From here no write to the bot lands: what is packed next is all there is.
        const moving = yield* store.setHome(bot.id, home);
        yield* host
          .markThreads({ botId: bot.id, mainThreadId, home, state: "moving" })
          .pipe(Effect.tapError(() => clearMove(moving).pipe(Effect.ignore)));
        if (input.whenBusy === "stop") yield* host.stopTurns(bot.id);
        const settled =
          input.whenBusy === "stop" ? yield* idleWithin(bot.id, STOP_WAIT) : yield* idle(bot.id);
        if (!settled) {
          yield* clearMove(moving);
          return yield* busy();
        }
        return yield* depart(bot.id);
      }),
    );
  });

  const keepHere: BotMove["Service"]["keepHere"] = Effect.fn("BotMove.keepHere")(function* (id) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const bot = yield* store.get(id);
        if (bot.home?.state === "moved") {
          return yield* new BotError({
            message: `${bot.displayName} runs on ${bot.home.label}. Move it back from there.`,
            botId: id,
          });
        }
        return yield* clearMove(bot);
      }),
    );
  });

  const recordArrival = (moveId: string, record: typeof MoveArrival.Type) =>
    encodeMoveArrival(record).pipe(
      Effect.flatMap((json) =>
        fs.writeFileString(path.join(botsDir, MOVES_DIR, moveId, ARRIVAL_FILE), json),
      ),
    );

  const removeQuietly = (target: string) =>
    fs.remove(target, { recursive: true, force: true }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("could not clear what a bot move left", {
          target,
          reason: error.message,
        }),
      ),
    );

  /**
   * Clears what arrivals left in the moves folder; runs under the move lock. A finished arrival
   * keeps the copy it replaced for a week, the newest one per bot. One that stopped halfway is
   * dropped, with the thread it imported, once the bot has arrived here by a later move: until
   * then its sender may still try it again.
   */
  const sweepMoves = Effect.fn("BotMove.sweepMoves")(function* () {
    const movesDir = path.join(botsDir, MOVES_DIR);
    const names = yield* fs.readDirectory(movesDir).pipe(Effect.orElseSucceed(() => []));
    if (names.length === 0) return;
    const bots = yield* store.listAll.pipe(Effect.orElseSucceed((): ReadonlyArray<Bot> => []));
    const mainThreads = new Set(bots.flatMap((bot) => bot.mainThreadId ?? []));
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    for (const name of names) {
      const dir = path.join(movesDir, name);
      const arrival = yield* fs
        .readFileString(path.join(dir, ARRIVAL_FILE))
        .pipe(Effect.flatMap(decodeMoveArrival), Effect.option);
      // Staged files only: the arrival stopped before importing, and a retry stages them again.
      if (arrival._tag === "None") {
        yield* removeQuietly(dir);
        continue;
      }
      const { botId, threadId, startedAt, arrivedAt } = arrival.value;
      if (arrivedAt === undefined) {
        const later = bots.find((bot) => bot.id === botId)?.arrivedFrom;
        if (later === undefined || later.moveId === name) continue;
        if (Date.parse(later.at) <= Date.parse(startedAt)) continue;
        if (!mainThreads.has(threadId)) yield* host.dropThread(threadId);
        yield* removeQuietly(dir);
        continue;
      }
      // The bot's latest arrival here is the newest copy; any other is older.
      const latest = bots.find((bot) => bot.id === botId)?.arrivedFrom?.moveId;
      const kept = yield* fs
        .exists(path.join(dir, "previous"))
        .pipe(Effect.orElseSucceed(() => false));
      if (
        !kept ||
        name !== latest ||
        nowMs - Date.parse(arrivedAt) > Duration.toMillis(KEEP_PREVIOUS)
      ) {
        yield* removeQuietly(dir);
      }
    }
  });

  /**
   * Deletes bundles uploaded before this start. Who uploaded each was kept in memory, so none
   * can be imported any more.
   */
  const sweepStaleBundles = Effect.gen(function* () {
    const { attachmentsDir } = config;
    const suffix = `.${BOT_BUNDLE_EXTENSION}`;
    for (const entry of yield* fs
      .readDirectory(attachmentsDir)
      .pipe(Effect.orElseSucceed(() => []))) {
      if (!entry.endsWith(suffix)) continue;
      const attachmentId = entry.slice(0, -suffix.length);
      if (
        parseThreadSegmentFromAttachmentId(attachmentId) === PENDING_ATTACHMENT_THREAD_SEGMENT &&
        parseAttachmentFileExtension(attachmentId) === BOT_BUNDLE_EXTENSION
      ) {
        yield* deletePendingAttachment(attachmentId);
      }
    }
  }).pipe(Effect.provide(services), Effect.provideService(ServerConfig.ServerConfig, config));

  const arrive: BotMove["Service"]["arrive"] = Effect.fn("BotMove.arrive")(
    function* (input, bundle, caller) {
      if (input.source.environmentId !== caller.environmentId) {
        return yield* fail("failed", "A bot moves here only from the environment that runs it.");
      }
      if (
        (yield* BotBundle.sha256Hex(bundle).pipe(Effect.provide(services))) !== input.bundle.sha256
      ) {
        return yield* fail("failed", "The bot's files changed in transit. Move it again.");
      }
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const botId = input.bot.id;
          const existing = (yield* store.listAll).find((candidate) => candidate.id === botId);
          if (
            existing?.arrivedFrom?.moveId === input.moveId &&
            botRunsHere(existing) &&
            existing.mainThreadId !== null
          ) {
            // It landed before the answer was lost; the record may still read unfinished.
            const recorded = yield* fs
              .exists(path.join(botsDir, MOVES_DIR, input.moveId, ARRIVAL_FILE))
              .pipe(Effect.orElseSucceed(() => false));
            if (recorded) {
              const { at } = existing.arrivedFrom;
              yield* recordArrival(input.moveId, {
                botId,
                threadId: existing.mainThreadId,
                startedAt: at,
                arrivedAt: at,
              }).pipe(Effect.ignore);
            }
            yield* releaseHeld(botId);
            return { botId, mainThreadId: existing.mainThreadId, notices: [] };
          }
          if (existing !== undefined && existing.home?.state !== "moved") {
            return yield* fail(
              "conflict",
              `${existing.displayName} already runs on this computer too, so it was not replaced.`,
              botId,
            );
          }
          const botDir = path.join(botsDir, botId);
          const moveDir = path.join(botsDir, MOVES_DIR, input.moveId);
          const staging = path.join(moveDir, "incoming");
          const previous = path.join(moveDir, "previous");
          const ioFailure = (message: string) => () => fail("failed", message, botId);
          yield* fs
            .remove(staging, { recursive: true, force: true })
            .pipe(Effect.mapError(ioFailure("The bot's files could not be staged.")));
          yield* BotBundle.unpack(bundle, staging).pipe(
            Effect.provide(services),
            Effect.mapError((error) => fail("failed", error.message, botId)),
          );
          const workspacePath = path.join(botDir, "workspace");
          const mainThreadId = yield* host
            .importMainThread({
              bot: input.bot,
              moveId: input.moveId,
              source: input.source,
              messages: input.messages,
              workspacePath,
              runtimeMode: caller.runtimeMode,
              interactionMode: caller.interactionMode,
              linkOrigin: caller.linkOrigin,
            })
            .pipe(Effect.mapError(fromBotError));
          const startedAt = yield* now;
          const writeArrival = (arrivedAt?: string) =>
            recordArrival(input.moveId, {
              botId,
              threadId: mainThreadId,
              startedAt,
              ...(arrivedAt === undefined ? {} : { arrivedAt }),
            }).pipe(Effect.mapError(ioFailure("The bot's arrival could not be recorded.")));
          yield* writeArrival();
          // The copy this replaces is kept once, beside the move; a retry finds it already there.
          const keptPrevious = yield* fs.exists(previous).pipe(Effect.orElseSucceed(() => false));
          if (existing !== undefined && !keptPrevious) {
            yield* fs
              .rename(botDir, previous)
              .pipe(Effect.mapError(ioFailure("The bot's earlier copy could not be set aside.")));
          } else {
            yield* fs
              .remove(botDir, { recursive: true, force: true })
              .pipe(Effect.mapError(ioFailure("A partial earlier arrival could not be cleared.")));
          }
          yield* fs
            .rename(staging, botDir)
            .pipe(Effect.mapError(ioFailure("The bot's files could not be put in place.")));
          for (const directory of ["memories", "skills", "workspace"]) {
            yield* fs
              .makeDirectory(path.join(botDir, directory), { recursive: true })
              .pipe(Effect.mapError(ioFailure("The bot's folders could not be created.")));
          }
          const primaryTaken = (yield* store.list).some(
            (other) => other.id !== botId && other.primary,
          );
          const notices: Array<string> = [];
          if (input.bot.primary && primaryTaken) {
            notices.push(
              `${input.bot.displayName} arrived as an ordinary bot: this computer already has a primary bot.`,
            );
          }
          const { home: _home, ...arriving } = input.bot;
          const bot = yield* store
            .receive({
              ...arriving,
              primary: input.bot.primary && !primaryTaken,
              mainThreadId,
              toolPermissions: existing?.toolPermissions ?? {},
              arrivedFrom: {
                moveId: input.moveId,
                environmentId: caller.environmentId,
                label: caller.label,
                at: yield* now,
              },
              updatedAt: yield* now,
            })
            .pipe(Effect.mapError(fromBotError));
          notices.push(
            ...(yield* host.createTasks({
              bot,
              tasks: input.tasks,
              workspacePath,
              runtimeMode: caller.runtimeMode,
            })),
          );
          yield* writeArrival(yield* now);
          yield* releaseHeld(botId);
          yield* sweepMoves();
          return { botId, mainThreadId, notices };
        }),
      );
    },
  );

  const resume = lock.withPermits(1)(
    Effect.gen(function* () {
      for (const bot of yield* store.listAll) {
        if (bot.home?.state !== "moving") continue;
        yield* depart(bot.id).pipe(
          Effect.catch((error) =>
            Effect.logWarning("bot move stopped", { botId: bot.id, reason: error.message }),
          ),
        );
      }
    }),
  );

  const start_: BotMove["Service"]["start_"] = Effect.fn("BotMove.start_")(function* () {
    yield* forkParked(
      Stream.tick(RETRY_EVERY).pipe(
        Stream.runForEach(() => resume),
        Effect.ignoreCause({ log: true }),
      ),
    );
    yield* forkParked(
      sweepStaleBundles.pipe(
        Effect.andThen(
          lock
            .withPermits(1)(sweepMoves())
            .pipe(Effect.repeat(Schedule.spaced(SWEEP_EVERY))),
        ),
        Effect.ignoreCause({ log: true }),
      ),
    );
  });

  return BotMove.of({ move, keepHere, arrive, start_ });
});

export const layer = Layer.effect(BotMove, make);
