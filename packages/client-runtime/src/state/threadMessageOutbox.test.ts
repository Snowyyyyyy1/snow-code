import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type OrchestrationV2ShellSnapshot,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  makeThreadMessageOutboxStore,
  type PendingThreadMessage,
  ThreadMessageOutboxStore,
} from "../platform/threadMessageOutboxStore.ts";
import type { EnvironmentShellStatus } from "./shell.ts";
import { createThreadMessageOutbox } from "./threadMessageOutbox.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-outbox");
const THREAD_ID = ThreadId.make("thread-outbox");

const message = (name: string): PendingThreadMessage => ({
  environmentId: ENVIRONMENT_ID,
  threadId: THREAD_ID,
  messageId: MessageId.make(`message:${name}`),
  commandId: CommandId.make(`command:${name}`),
  text: name,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  dispatchMode: "auto",
  createdAt: "2026-12-07T00:00:00.000Z",
});

/** What a send attempt does. "lost" lands the message but loses the reply, like a socket that drops. */
type Outcome = "answer" | "lost" | "refuse";

/** A server that answers a command id once, as the orchestrator's receipts do. */
function makeServer() {
  const messages: Array<MessageId> = [];
  const receipts = new Set<CommandId>();
  const attempts: Array<CommandId> = [];
  const outcomes: Array<Outcome> = [];
  const send = (entry: PendingThreadMessage) =>
    Effect.suspend(() => {
      attempts.push(entry.commandId);
      const outcome = outcomes.shift() ?? "answer";
      if (outcome === "refuse") {
        return Effect.fail({
          _tag: "OrchestrationDispatchCommandError",
          message: "Thread is busy",
        });
      }
      if (!receipts.has(entry.commandId)) {
        receipts.add(entry.commandId);
        messages.push(entry.messageId);
      }
      return outcome === "lost"
        ? Effect.fail({ _tag: "RpcClientError", message: "The socket closed." })
        : Effect.void;
    });
  return { messages, attempts, outcomes, send };
}

/** One app start: its own registry and atoms over storage that outlives it. */
const startApp = Effect.fn("startApp")(function* (input: {
  readonly storage: { value: string | null };
  readonly server: ReturnType<typeof makeServer>;
  readonly status: EnvironmentShellStatus;
}) {
  const store = makeThreadMessageOutboxStore((next) =>
    Effect.sync(() => {
      input.storage.value = next(input.storage.value) ?? input.storage.value;
    }),
  );
  const runtime = Atom.runtime(Layer.succeed(ThreadMessageOutboxStore, store));
  const statusAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellStatus>(input.status),
  );
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(null),
  );
  const outbox = createThreadMessageOutbox({
    runtime,
    snapshotAtom,
    shellStatusAtom: statusAtom,
    send: (_registry, entry) => input.server.send(entry),
  });
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  registry.mount(outbox.syncAtom);
  const entriesAtom = outbox.environmentEntriesAtom(ENVIRONMENT_ID);
  registry.mount(entriesAtom);
  return {
    registry,
    outbox,
    entries: () => registry.get(entriesAtom),
    setStatus: (status: EnvironmentShellStatus) =>
      Effect.sync(() => registry.set(statusAtom(ENVIRONMENT_ID), status)),
    waitForEntries: (done: (entries: ReadonlyArray<PendingThreadMessage>) => boolean) =>
      Effect.callback<void>((resume) => {
        if (done(registry.get(entriesAtom))) return resume(Effect.void);
        const unsubscribe = registry.subscribe(entriesAtom, (value) => {
          if (!done(value)) return;
          unsubscribe();
          resume(Effect.void);
        });
        return Effect.sync(unsubscribe);
      }),
  };
});

describe("thread message outbox", () => {
  it.effect("keeps offline messages across a restart and sends them in order once live", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const server = makeServer();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const app = yield* startApp({ storage, server, status: "cached" });
            for (const name of ["first", "second"]) {
              yield* app.outbox.enqueue.run(app.registry, message(name));
            }
            expect(app.entries().map((entry) => entry.text)).toEqual(["first", "second"]);
          }),
        );
        expect(server.attempts).toEqual([]);

        const restarted = yield* startApp({ storage, server, status: "cached" });
        yield* restarted.waitForEntries((entries) => entries.length === 2);
        yield* restarted.setStatus("live");
        yield* restarted.waitForEntries((entries) => entries.length === 0);
        expect(server.messages).toEqual([
          MessageId.make("message:first"),
          MessageId.make("message:second"),
        ]);
      }),
    ),
  );

  it.effect("sends again under the same command id after a lost reply, and lands once", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = makeServer();
        server.outcomes.push("lost");
        const app = yield* startApp({ storage: { value: null }, server, status: "live" });
        const lost = yield* Deferred.make<void>();
        const send = server.send;
        server.send = (entry) =>
          send(entry).pipe(Effect.ensuring(Deferred.succeed(lost, undefined)));
        yield* app.outbox.enqueue.run(app.registry, message("only"));
        yield* Deferred.await(lost);
        expect(app.entries()).toHaveLength(1);

        // The reconnect drains again at once.
        yield* app.setStatus("synchronizing");
        yield* app.setStatus("live");
        yield* app.waitForEntries((entries) => entries.length === 0);
        expect(server.attempts).toEqual([
          CommandId.make("command:only"),
          CommandId.make("command:only"),
        ]);
        expect(server.messages).toEqual([MessageId.make("message:only")]);
      }),
    ),
  );

  it.effect("keeps a refused message, marked, sends the next, and cancels on request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = makeServer();
        server.outcomes.push("refuse");
        const app = yield* startApp({ storage: { value: null }, server, status: "cached" });
        yield* app.outbox.enqueue.run(app.registry, message("refused"));
        yield* app.outbox.enqueue.run(app.registry, message("next"));
        yield* app.setStatus("live");
        yield* app.waitForEntries((entries) => entries.length === 1);
        expect(app.entries()[0]).toMatchObject({ text: "refused", failure: "Thread is busy" });
        expect(server.messages).toEqual([MessageId.make("message:next")]);

        const cancel = (commandId: CommandId) => app.outbox.cancel.run(app.registry, { commandId });
        expect(yield* cancel(CommandId.make("command:refused"))).toBe(true);
        expect(yield* cancel(CommandId.make("command:refused"))).toBe(false);
        expect(app.entries()).toEqual([]);
      }),
    ),
  );

  it.effect("cancels a message before its environment is back, so it is never sent", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = makeServer();
        const app = yield* startApp({ storage: { value: null }, server, status: "cached" });
        yield* app.outbox.enqueue.run(app.registry, message("cancelled"));
        yield* app.outbox.enqueue.run(app.registry, message("kept"));
        yield* app.outbox.cancel.run(app.registry, {
          commandId: CommandId.make("command:cancelled"),
        });
        yield* app.setStatus("live");
        yield* app.waitForEntries((entries) => entries.length === 0);
        expect(server.attempts).toEqual([CommandId.make("command:kept")]);
      }),
    ),
  );
});
