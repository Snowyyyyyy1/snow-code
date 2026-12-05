import { addThreadToToday } from "@t3tools/client-runtime/state/todos";
import { type EnvironmentId, type ProjectId, type ThreadId, TodoId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { todoEnvironment } from "../../state/todos";
import { useAtomCommand } from "../../state/use-atom-command";

/** Puts a thread on today's page, moving its open to-do there instead of writing a second one. */
export function useAddThreadToToday() {
  const gt = useGT();
  const upsert = useAtomCommand(todoEnvironment.upsert, { reportFailure: false });
  return async (thread: {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly title: string;
    readonly projectId: ProjectId | null;
  }) => {
    const todos = await Effect.runPromise(
      // A live list stays `waiting` while subscribed, so take the first loaded value.
      AtomRegistry.getResult(
        appAtomRegistry,
        todoEnvironment.forEnvironment(thread.environmentId),
      ).pipe(
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    );
    if (todos === null) {
      Dialog.alert(gt`Could not add to Today`, gt`The to-do list has not loaded yet.`);
      return;
    }
    const today = DateTime.formatIsoDate(
      DateTime.setZone(DateTime.nowUnsafe(), DateTime.zoneMakeLocal()),
    );
    const result = await upsert({
      environmentId: thread.environmentId,
      input: addThreadToToday(todos, thread, today, () => TodoId.make(uuidv4())),
    });
    if (result._tag === "Failure") {
      Dialog.alert(gt`Could not add to Today`, gt`Try again in a moment.`);
    }
  };
}
