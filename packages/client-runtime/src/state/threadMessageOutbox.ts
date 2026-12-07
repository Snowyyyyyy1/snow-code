import type { CommandId, EnvironmentId, OrchestrationV2ShellSnapshot } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import { Atom, type AtomRegistry } from "effect/reactivity";

import {
  type PendingThreadMessage,
  type PendingThreadMessages,
  type ThreadMessageOutboxStorageError,
  ThreadMessageOutboxStore,
} from "../platform/threadMessageOutboxStore.ts";
import type { EnvironmentShellStatus } from "./shell.ts";
import { type AtomCommand, provideAtomRuntime } from "./runtime.ts";
import {
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
} from "./threadOutbox.ts";

const sameEntries = (a: PendingThreadMessages, b: PendingThreadMessages) =>
  a.length === b.length &&
  a.every(
    (entry, index) =>
      entry.commandId === b[index]!.commandId && entry.failure === b[index]!.failure,
  );

/** The server's own words for a refusal; empty when it gave none, which the client words. */
function failureText(error: unknown): string {
  return typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
    ? error.message
    : "";
}

/**
 * Messages for existing threads, written while their environment is away: stored on the device,
 * shown as waiting, and sent in the order written once the environment's shell is live again.
 * Each is sent under the command id it got when written, so a resend after a lost reply cannot
 * land twice. A transport failure keeps it and retries; a refusal keeps it, marked, for the user.
 */
export function createThreadMessageOutbox<R, E, SendError>(input: {
  readonly runtime: Atom.AtomRuntime<R, E>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly shellStatusAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellStatus>;
  /** Starts the turn under the entry's command and message ids, without resending on its own. */
  readonly send: (
    registry: AtomRegistry.AtomRegistry,
    entry: PendingThreadMessage,
  ) => Effect.Effect<unknown, SendError>;
}) {
  const entriesAtom = Atom.make<PendingThreadMessages>([]).pipe(Atom.keepAlive);
  // Storage is shared with other tabs, so memory takes each result in the order storage gave it.
  const order = Semaphore.makeUnsafe(1);
  const update = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    change: (stored: PendingThreadMessages) => PendingThreadMessages,
  ) {
    const store = yield* ThreadMessageOutboxStore;
    return yield* store.update(change).pipe(
      Effect.tap((entries) =>
        Effect.sync(() => {
          if (!sameEntries(registry.get(entriesAtom), entries)) {
            registry.set(entriesAtom, entries);
          }
        }),
      ),
      order.withPermit,
    );
  });
  const read = (registry: AtomRegistry.AtomRegistry) => update(registry, (stored) => stored);
  const change = (
    registry: AtomRegistry.AtomRegistry,
    commandId: CommandId,
    next: (entry: PendingThreadMessage) => PendingThreadMessage | null,
  ) =>
    update(registry, (stored) => {
      const index = stored.findIndex((entry) => entry.commandId === commandId);
      if (index === -1) return stored;
      const replacement = next(stored[index]!);
      return replacement === null
        ? stored.filter((_, position) => position !== index)
        : stored.map((entry, position) => (position === index ? replacement : entry));
    });

  // Environments whose drain is running; a message written meanwhile is read by its loop.
  const draining = new Set<EnvironmentId>();
  const drain = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) {
    let attempt = 0;
    for (;;) {
      // Read each time: this or another tab may have cancelled or sent one meanwhile.
      const next = (yield* read(registry)).find(
        (entry) => entry.environmentId === environmentId && entry.failure === undefined,
      );
      if (next === undefined) return;
      const snapshot = registry.get(input.snapshotAtom(environmentId));
      const action = resolveThreadOutboxDeliveryAction({
        isCreation: false,
        // A shell that leaves older settled threads out cannot tell a hidden thread from a
        // deleted one, so the server decides.
        threadExists:
          snapshot === null ||
          snapshot.olderSettled !== undefined ||
          snapshot.threads.some((thread) => thread.id === next.threadId),
        shellStatus: "live",
        environmentConnected: true,
      });
      // The thread was deleted, and the message has nowhere to go.
      if (action === "remove") {
        yield* change(registry, next.commandId, () => null);
        continue;
      }
      if (action === "wait") return;
      const sent = yield* Effect.exit(input.send(registry, next));
      if (Exit.isSuccess(sent)) {
        attempt = 0;
        yield* change(registry, next.commandId, () => null);
        continue;
      }
      const failed = sent.cause.reasons.find(Cause.isFailReason);
      // Later messages wait behind this one, so the order they were written in holds.
      if (failed === undefined || shouldRetryThreadOutboxDelivery(failed.error)) {
        attempt += 1;
        yield* Effect.sleep(threadOutboxRetryDelayMs(attempt));
        continue;
      }
      yield* change(registry, next.commandId, (entry) => ({
        ...entry,
        failure: failureText(failed.error),
      }));
    }
  });
  // Rebuilt on each shell status, which stops a drain when the shell is no longer live.
  const drainAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime.atom((get) =>
      get(input.shellStatusAtom(environmentId)) === "live"
        ? Effect.suspend(() => {
            draining.add(environmentId);
            return drain(get.registry, environmentId);
          }).pipe(Effect.ensuring(Effect.sync(() => draining.delete(environmentId))))
        : Effect.void,
    ),
  );
  const loadAtom = input.runtime.atom((get) => Effect.asVoid(read(get.registry)));

  /** Mounted once by the app: loads what is stored and drains every environment that has some. */
  const syncAtom = Atom.make((get) => {
    get.mount(loadAtom);
    const environments = new Set(get(entriesAtom).map((entry) => entry.environmentId));
    for (const environmentId of environments) get.mount(drainAtom(environmentId));
  });

  const environmentEntriesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(entriesAtom).filter((entry) => entry.environmentId === environmentId)),
  );

  const enqueue: AtomCommand<PendingThreadMessage, void, ThreadMessageOutboxStorageError | E> = {
    label: "thread-message-outbox:enqueue",
    run: (registry, entry) =>
      update(registry, (stored) =>
        stored.some((candidate) => candidate.commandId === entry.commandId)
          ? stored
          : [...stored, entry],
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            // A live environment whose drain already ended takes the new message at once.
            if (
              !draining.has(entry.environmentId) &&
              registry.get(input.shellStatusAtom(entry.environmentId)) === "live"
            ) {
              registry.refresh(drainAtom(entry.environmentId));
            }
          }),
        ),
        Effect.asVoid,
        provideAtomRuntime(registry, input.runtime),
      ),
  };

  /** Removes a message that has not been sent. False when it was sent or removed already. */
  const cancel: AtomCommand<
    { readonly commandId: CommandId },
    boolean,
    ThreadMessageOutboxStorageError | E
  > = {
    label: "thread-message-outbox:cancel",
    run: (registry, { commandId }) => {
      let removed = false;
      return change(registry, commandId, () => {
        removed = true;
        return null;
      }).pipe(
        Effect.map(() => removed),
        provideAtomRuntime(registry, input.runtime),
      );
    },
  };

  return { syncAtom, environmentEntriesAtom, enqueue, cancel };
}
