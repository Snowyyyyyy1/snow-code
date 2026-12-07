import {
  CommandId,
  EnvironmentId,
  MessageId,
  ModelSelection,
  OrchestrationMessageContext,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/**
 * A message for an existing thread, written while its environment was away. It keeps the ids it
 * was given at the tap: the server answers a command id only once, so sending it again after a
 * lost reply cannot add the message twice.
 */
export const PendingThreadMessage = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  dispatchMode: Schema.Literals(["auto", "queue", "steer", "restart", "start"]),
  titleSeed: Schema.optional(Schema.String),
  createdAt: Schema.String,
  /**
   * Set once the environment refused it, to the server's reason (empty when it gave none). A
   * refused message stays, unsent, until the user removes it.
   */
  failure: Schema.optional(Schema.String),
});
export type PendingThreadMessage = typeof PendingThreadMessage.Type;
export type PendingThreadMessages = ReadonlyArray<PendingThreadMessage>;

const Stored = Schema.fromJsonString(
  Schema.Struct({ entries: Schema.Array(PendingThreadMessage) }),
);
const decodeStored = Schema.decodeUnknownExit(Stored);
const encodeStored = Schema.encodeSync(Stored);

export class ThreadMessageOutboxStorageError extends Schema.TaggedError<ThreadMessageOutboxStorageError>()(
  "ThreadMessageOutboxStorageError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not keep the message for later.";
  }
}

/**
 * Messages waiting for their environment, in the order they were written. Kept apart from the
 * environment cache so clearing the cache does not drop them. Removing the environment does.
 */
export interface ThreadMessageOutboxStoreShape {
  /** Stores `change(stored)` in one step and returns it. Returning `stored` itself only reads. */
  readonly update: (
    change: (stored: PendingThreadMessages) => PendingThreadMessages,
  ) => Effect.Effect<PendingThreadMessages, ThreadMessageOutboxStorageError>;
  readonly clearEnvironment: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<void, ThreadMessageOutboxStorageError>;
}

/**
 * `modify` replaces the stored text with `next(stored)`, or keeps it when that is null. Text that
 * no longer decodes reads as empty. Same contract as `makeThreadTriageOutboxStore`.
 */
export function makeThreadMessageOutboxStore(
  modify: (
    next: (stored: string | null) => string | null,
  ) => Effect.Effect<void, ThreadMessageOutboxStorageError>,
): ThreadMessageOutboxStoreShape {
  // Platforms whose `modify` reads and writes in separate steps rely on this to not interleave.
  const lock = Semaphore.makeUnsafe(1);
  const update: ThreadMessageOutboxStoreShape["update"] = (change) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        let result: PendingThreadMessages = [];
        return modify((raw) => {
          const decoded = raw === null ? undefined : decodeStored(raw);
          const stored =
            decoded !== undefined && Exit.isSuccess(decoded) ? decoded.value.entries : [];
          result = change(stored);
          return result === stored ? null : encodeStored({ entries: result });
        }).pipe(Effect.map(() => result));
      }),
    );
  return {
    update,
    clearEnvironment: (environmentId) =>
      update((stored) =>
        stored.some((entry) => entry.environmentId === environmentId)
          ? stored.filter((entry) => entry.environmentId !== environmentId)
          : stored,
      ).pipe(Effect.asVoid),
  };
}

export class ThreadMessageOutboxStore extends Context.Reference<ThreadMessageOutboxStoreShape>(
  "@t3tools/client-runtime/state/ThreadMessageOutboxStore",
  {
    defaultValue: () => {
      let value: string | null = null;
      return makeThreadMessageOutboxStore((next) =>
        Effect.sync(() => {
          value = next(value) ?? value;
        }),
      );
    },
  },
) {}
