import { EnvironmentId, type Todo, TodoId, type TodosUpdate, WS_METHODS } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createTodoEnvironmentAtoms, type TodosAcrossEnvironments } from "./todos.ts";

const todo = (id: string, text = id): Todo => ({
  id: TodoId.make(id),
  parentId: null,
  orderKey: "n",
  text,
  notes: null,
  projectId: null,
  day: "2026-12-04",
  isTodo: true,
  remindAt: null,
  reminderFiredAt: null,
  completedAt: null,
  completedBy: null,
  threadId: null,
  autoComplete: true,
  createdAt: "2026-12-04T00:00:00.000Z",
  updatedAt: "2026-12-04T00:00:00.000Z",
});

it.effect("merges every environment's list and applies each change", () =>
  Effect.gen(function* () {
    const home = EnvironmentId.make("home");
    const vps = EnvironmentId.make("vps");
    const feeds = new Map<EnvironmentId, Queue.Queue<TodosUpdate>>();
    const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>();
    for (const environmentId of [home, vps]) {
      const feed = yield* Queue.unbounded<TodosUpdate>();
      feeds.set(environmentId, feed);
      const client = {
        [WS_METHODS.todosSubscribe]: () => Stream.fromQueue(feed),
      } as unknown as RpcSession["client"];
      supervisors.set(
        environmentId,
        EnvironmentSupervisor.of({
          target: { environmentId, label: environmentId },
          session: yield* SubscriptionRef.make(Option.some({ client })),
        } as unknown as EnvironmentSupervisor["Service"]),
      );
    }
    const environment = EnvironmentRegistry.of({
      followStream: (environmentId, stream) =>
        Stream.provideService(stream, EnvironmentSupervisor, supervisors.get(environmentId)!),
    } as Pick<EnvironmentRegistry["Service"], "followStream"> as EnvironmentRegistry["Service"]);
    const todos = createTodoEnvironmentAtoms(
      Atom.runtime(Layer.succeed(EnvironmentRegistry, environment)),
    );
    const registry = yield* Effect.acquireRelease(
      Effect.sync(() => AtomRegistry.make()),
      (registry) => Effect.sync(() => registry.dispose()),
    );
    const views = yield* Queue.unbounded<TodosAcrossEnvironments>();
    const unmount = registry.subscribe(
      todos.acrossEnvironments([vps, home]),
      (view) => Queue.offerUnsafe(views, view),
      { immediate: true },
    );
    yield* Effect.addFinalizer(() => Effect.sync(unmount));
    const settled = (predicate: (view: TodosAcrossEnvironments) => boolean) =>
      Effect.gen(function* () {
        let view = yield* Queue.take(views);
        while (!predicate(view)) view = yield* Queue.take(views);
        return view;
      });
    const texts = (view: TodosAcrossEnvironments) =>
      view.todos.map(({ environmentId, todo }) => `${environmentId}:${todo.text}`).sort();

    expect((yield* Queue.take(views)).waiting).toBe(true);
    yield* Queue.offer(feeds.get(home)!, { _tag: "snapshot", todos: [todo("a"), todo("b")] });
    yield* Queue.offer(feeds.get(vps)!, { _tag: "snapshot", todos: [todo("c")] });
    expect(texts(yield* settled((view) => !view.waiting))).toEqual(["home:a", "home:b", "vps:c"]);

    yield* Queue.offer(feeds.get(home)!, {
      _tag: "changed",
      todos: [todo("b", "b edited"), todo("d")],
      removed: [TodoId.make("a")],
    });
    expect(
      texts(
        yield* settled(
          (view) => view.todos.length === 3 && view.todos.some(({ todo }) => todo.id === "d"),
        ),
      ),
    ).toEqual(["home:b edited", "home:d", "vps:c"]);
  }).pipe(Effect.scoped),
);
