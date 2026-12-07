import { createThreadMessageOutbox } from "@t3tools/client-runtime/state/thread-message-outbox";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell } from "./shell";
import { threadEnvironment, threadFamilies } from "./threads";

/** Messages written to existing threads while their environment was away; see the composer. */
export const threadMessageOutbox = createThreadMessageOutbox({
  runtime: connectionAtomRuntime,
  snapshotAtom: threadFamilies.snapshotAtom,
  shellStatusAtom: environmentShell.statusAtom,
  send: (registry, entry) =>
    threadEnvironment.startTurn.run(registry, {
      environmentId: entry.environmentId,
      input: {
        commandId: entry.commandId,
        threadId: entry.threadId,
        message: {
          messageId: entry.messageId,
          role: "user",
          text: entry.text,
          attachments: [],
          ...(entry.context === undefined ? {} : { context: entry.context }),
        },
        modelSelection: entry.modelSelection,
        ...(entry.titleSeed === undefined ? {} : { titleSeed: entry.titleSeed }),
        runtimeMode: entry.runtimeMode,
        interactionMode: entry.interactionMode,
        dispatchMode: entry.dispatchMode,
        createdAt: entry.createdAt,
        // The outbox retries on its own, after the environment is back.
        resendAfterSocketLoss: false,
      },
    }),
});
