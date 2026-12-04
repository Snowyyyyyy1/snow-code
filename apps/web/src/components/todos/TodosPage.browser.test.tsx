import type { ScopedTodo } from "@t3tools/client-runtime/state/todos";
import {
  EnvironmentId,
  type Todo,
  TodoId,
  type TodoDeleteInput,
  type TodoUpsertInput,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const testState = vi.hoisted(() => {
  const todosAtom = {};
  const permissionAtom = {};
  return {
    todosAtom,
    permissionAtom,
    commands: {
      upsert: { permissionAtom: () => permissionAtom },
      delete: { permissionAtom: () => permissionAtom },
      restore: { permissionAtom: () => permissionAtom },
    },
    todos: [] as ScopedTodo[],
    view: { todos: [], waiting: false, failedEnvironmentIds: [] } as {
      todos: ScopedTodo[];
      waiting: boolean;
      failedEnvironmentIds: EnvironmentId[];
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  const React = await import("react");
  return {
    ...actual,
    RegistryContext: React.createContext({ get: () => testState.view }) as never,
    useAtomValue: ((atom: unknown) =>
      atom === testState.todosAtom ? testState.view : true) as never,
  };
});

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useSearch: (() => ({ view: "today" })) as never,
}));

vi.mock(import("~/state/todos"), async () => ({
  todoEnvironment: {
    acrossEnvironments: () => testState.todosAtom,
    upsert: testState.commands.upsert,
    delete: testState.commands.delete,
    restore: testState.commands.restore,
  } as never,
}));

vi.mock(import("~/state/environments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useConnectedEnvironmentIds: (() => [EnvironmentId.make("home")]) as never,
    usePrimaryEnvironmentId: () => EnvironmentId.make("home"),
    useEnvironments: (() => ({
      environments: [{ environmentId: EnvironmentId.make("home"), label: "Home" }],
    })) as never,
  };
});

vi.mock(import("~/state/entities"), async (original) => {
  const actual = await original();
  return { ...actual, useProjects: (() => []) as never };
});

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: unknown) => (value: unknown) => execute(command, value)) as never,
  };
});

function refreshView() {
  testState.view = {
    todos: [...testState.todos],
    waiting: false,
    failedEnvironmentIds: [],
  };
}

function execute(command: unknown, value: unknown) {
  const envelope = value as {
    environmentId: EnvironmentId;
    input: TodoUpsertInput | TodoDeleteInput;
  };
  if (command === testState.commands.delete) {
    const input = envelope.input as TodoDeleteInput;
    const removed = new Set<TodoId>([input.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const scoped of testState.todos) {
        const { id, parentId } = scoped.todo;
        if (parentId !== null && removed.has(parentId) && !removed.has(id)) {
          removed.add(id);
          grew = true;
        }
      }
    }
    testState.todos = testState.todos.filter(
      (scoped) => scoped.environmentId !== envelope.environmentId || !removed.has(scoped.todo.id),
    );
    refreshView();
    return Promise.resolve({ _tag: "Success" as const, value: { deletedIds: [...removed] } });
  }

  const input = envelope.input as TodoUpsertInput;
  const existing = testState.todos.find(
    (scoped) => scoped.environmentId === envelope.environmentId && scoped.todo.id === input.id,
  );
  const now = "2026-12-04T12:00:00.000Z";
  const base: Todo =
    existing?.todo ??
    ({
      id: input.id,
      parentId: null,
      orderKey: "n",
      text: "",
      notes: null,
      projectId: null,
      dueOn: null,
      remindAt: null,
      reminderFiredAt: null,
      completedAt: null,
      completedBy: null,
      threadId: null,
      autoComplete: true,
      createdAt: now,
      updatedAt: now,
    } satisfies Todo);
  const { completed, id: _id, ...fields } = input;
  const todo: Todo = {
    ...base,
    ...fields,
    ...(completed === undefined
      ? {}
      : completed
        ? {
            completedAt: base.completedAt ?? now,
            completedBy: base.completedBy ?? ("user" as const),
          }
        : { completedAt: null, completedBy: null }),
    updatedAt: now,
  };
  if (existing === undefined) testState.todos.push({ environmentId: envelope.environmentId, todo });
  else
    testState.todos = testState.todos.map((scoped) =>
      scoped === existing ? { ...scoped, todo } : scoped,
    );
  refreshView();
  return Promise.resolve({ _tag: "Success" as const, value: todo });
}

import { TodosPage } from "./TodosPage";

const inputs = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLInputElement>("[data-todo-input-key]"),
];

describe("TodosPage outline editing", () => {
  it("writes a three-level outline and checks off the leaf without leaving the keyboard", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    testState.todos = [];
    refreshView();
    await using screen = await render(<TodosPage />, { router: "/todos" });

    await userEvent.type(screen.getByRole("textbox", { name: "Add a to-do" }), "Plan");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(inputs(screen.container)).toHaveLength(1));
    expect(inputs(screen.container)[0]).toHaveValue("Plan");
    expect(document.activeElement).toBe(inputs(screen.container)[0]);

    await userEvent.keyboard("{Enter}First{Tab}{Enter}Second{Tab}");
    await vi.waitFor(() => expect(inputs(screen.container)).toHaveLength(3));

    const values = inputs(screen.container).map((input) => input.value);
    expect(values).toEqual(["Plan", "First", "Second"]);
    const byText = new Map(testState.todos.map(({ todo }) => [todo.text, todo]));
    const plan = byText.get("Plan")!;
    const first = byText.get("First")!;
    const second = byText.get("Second")!;
    expect(first.parentId).toBe(plan.id);
    expect(second.parentId).toBe(first.id);
    expect(document.activeElement).toBe(inputs(screen.container)[2]);

    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await vi.waitFor(() =>
      expect(
        testState.todos.find(({ todo }) => todo.text === "Second")?.todo.completedAt,
      ).not.toBeNull(),
    );
  });
});
