import {
  applyTodosUpdate,
  type EnvironmentId,
  type IsoDate,
  type ProjectId,
  type ThreadId,
  type Todo,
  type TodoId,
  type TodoUpsertInput,
  type TodosUpdate,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe, type EnvironmentRpcInput } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

/** A to-do and the environment that stores it. */
export interface ScopedTodo {
  readonly environmentId: EnvironmentId;
  readonly todo: Todo;
}

export interface TodosAcrossEnvironments {
  readonly todos: ReadonlyArray<ScopedTodo>;
  /** Some environment has not sent its list yet. */
  readonly waiting: boolean;
  readonly failedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}

export function createTodoEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const live = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:todos:live",
    subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.todosSubscribe>) =>
      subscribe(WS_METHODS.todosSubscribe, input).pipe(
        Stream.mapAccum(
          (): ReadonlyArray<Todo> | undefined => undefined,
          (todos, update: TodosUpdate) => {
            const next = applyTodosUpdate(todos, update);
            return [next, [next]] as const;
          },
        ),
      ),
  });
  const forEnvironment = (environmentId: EnvironmentId) => live({ environmentId, input: {} });

  // Keyed by a JSON array of environment ids, like `workflowsLiveAcross`, to read them as one.
  const acrossEnvironments = Atom.family((environmentIdsKey: string) => {
    const sources = (JSON.parse(environmentIdsKey) as EnvironmentId[]).map((environmentId) => ({
      environmentId,
      atom: forEnvironment(environmentId),
    }));
    return Atom.make((get): TodosAcrossEnvironments => {
      const todos: ScopedTodo[] = [];
      const failedEnvironmentIds: EnvironmentId[] = [];
      let waiting = false;
      for (const { environmentId, atom } of sources) {
        const result = get(atom);
        if (AsyncResult.isSuccess(result)) {
          for (const todo of result.value) todos.push({ environmentId, todo });
        } else if (AsyncResult.isFailure(result)) {
          failedEnvironmentIds.push(environmentId);
        } else {
          waiting = true;
        }
      }
      return { todos, waiting, failedEnvironmentIds };
    }).pipe(Atom.withLabel(`environment-data:todos:across:${environmentIdsKey}`));
  });

  // One lane per environment, so an edit typed right after a create reaches the server after it.
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };

  return {
    forEnvironment,
    acrossEnvironments: (environmentIds: ReadonlyArray<EnvironmentId>) =>
      acrossEnvironments(JSON.stringify([...environmentIds].sort())),
    upsert: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:todos:upsert",
      tag: WS_METHODS.todosUpsert,
      scheduler,
      concurrency,
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:todos:delete",
      tag: WS_METHODS.todosDelete,
      scheduler,
      concurrency,
    }),
    restore: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:todos:restore",
      tag: WS_METHODS.todosRestore,
      scheduler,
      concurrency,
    }),
  };
}

/** The open to-do that links a thread, preferring one on `today`. */
export function openTodoForThread(
  todos: ReadonlyArray<Todo>,
  threadId: ThreadId,
  today: IsoDate,
): Todo | undefined {
  const linked = todos.filter((todo) => todo.threadId === threadId && todo.completedAt === null);
  return linked.find((todo) => todo.day === today) ?? linked[0];
}

/** Puts a thread on today's page: moves its open to-do there, or writes a new top-level line. */
export function addThreadToToday(
  todos: ReadonlyArray<Todo>,
  thread: {
    readonly id: ThreadId;
    readonly title: string;
    readonly projectId: ProjectId | null;
  },
  today: IsoDate,
  newId: () => TodoId,
): TodoUpsertInput {
  const existing = openTodoForThread(todos, thread.id, today);
  if (existing !== undefined) return { id: existing.id, parentId: null, day: today };
  return {
    id: newId(),
    text: thread.title,
    threadId: thread.id,
    projectId: thread.projectId,
    day: today,
  };
}
