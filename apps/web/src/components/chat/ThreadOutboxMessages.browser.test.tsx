import { RegistryContext } from "@effect/atom-react";
import type { PendingThreadMessage } from "@t3tools/client-runtime/platform";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

// The outbox runs over in-memory storage, with an environment that never comes back.
vi.mock(import("../../state/threadMessageOutbox"), async () => {
  const { createThreadMessageOutbox } =
    await import("@t3tools/client-runtime/state/thread-message-outbox");
  const { Atom } = await import("effect/reactivity");
  const { void: succeed } = await import("effect/Effect");
  const { empty } = await import("effect/Layer");
  return {
    threadMessageOutbox: createThreadMessageOutbox({
      runtime: Atom.runtime(empty),
      snapshotAtom: () => Atom.make(null),
      shellStatusAtom: () => Atom.make("cached" as const),
      send: () => succeed,
    }),
  };
});

import "~/index.css";
import { act, render } from "../../../test/render";
import { threadMessageOutbox } from "../../state/threadMessageOutbox";
import { ThreadOutboxMessages } from "./ThreadOutboxMessages";

const environmentId = EnvironmentId.make("environment-outbox");
const threadId = ThreadId.make("thread-outbox");

const entry = (name: string, failure?: string): PendingThreadMessage => ({
  environmentId,
  threadId,
  messageId: MessageId.make(`message:${name}`),
  commandId: CommandId.make(`command:${name}`),
  text: name,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  dispatchMode: "auto",
  createdAt: "2026-12-07T00:00:00.000Z",
  ...(failure === undefined ? {} : { failure }),
});

it("shows messages waiting to send, with a refused one marked, and cancels them", async () => {
  const registry = AtomRegistry.make();
  for (const pending of [entry("Written on the train"), entry("Refused one", "Thread is busy")]) {
    const queued = await runAtomCommand(registry, threadMessageOutbox.enqueue, pending);
    expect(queued._tag).toBe("Success");
  }
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ThreadOutboxMessages environmentId={environmentId} threadId={threadId} />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("Written on the train")).toBeVisible();
  await expect.element(screen.getByText("Waiting to send")).toBeVisible();
  await expect.element(screen.getByText("Not sent: Thread is busy")).toBeVisible();

  const cancelButtons = screen.getByRole("button", { name: "Cancel sending this message" });
  await act(() => cancelButtons.first().click());
  await expect.element(screen.getByText("Written on the train")).not.toBeInTheDocument();
  await act(() => cancelButtons.first().click());
  await expect
    .element(screen.getByRole("region", { name: "Messages waiting to send" }))
    .not.toBeInTheDocument();
});
