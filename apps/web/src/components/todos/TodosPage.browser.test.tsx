import type { ScopedTodo } from "@t3tools/client-runtime/state/todos";
import {
  EnvironmentId,
  type Todo,
  TodoId,
  type TodoDeleteInput,
  type TodoRestoreInput,
  type TodoUpsertInput,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";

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
    deleted: [] as ScopedTodo[],
    projects: [] as Array<{ environmentId: EnvironmentId; id: string; title: string }>,
    openedThreads: [] as Array<{ projectId: string; prompt: string | undefined }>,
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
  useSearch: (() => ({})) as never,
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
  return {
    ...actual,
    useProjects: (() => testState.projects) as never,
    useQuietThreadShell: () => null,
  };
});

vi.mock(import("~/hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: (() =>
    (projectRef: { projectId: string }, options?: { prompt?: string }) => {
      testState.openedThreads.push({ projectId: projectRef.projectId, prompt: options?.prompt });
      return Promise.resolve({ draftId: "draft-1", threadId: "thread-1" });
    }) as never,
}));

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
    input: TodoUpsertInput | TodoDeleteInput | TodoRestoreInput;
  };
  if (command === testState.commands.restore) {
    const ids = new Set((envelope.input as TodoRestoreInput).ids);
    const restored = testState.deleted.filter((scoped) => ids.has(scoped.todo.id));
    testState.deleted = testState.deleted.filter((scoped) => !ids.has(scoped.todo.id));
    testState.todos.push(...restored);
    refreshView();
    return Promise.resolve({
      _tag: "Success" as const,
      value: { restoredIds: restored.map((scoped) => scoped.todo.id) },
    });
  }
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
    const gone = (scoped: ScopedTodo) =>
      scoped.environmentId === envelope.environmentId && removed.has(scoped.todo.id);
    testState.deleted.push(...testState.todos.filter(gone));
    testState.todos = testState.todos.filter((scoped) => !gone(scoped));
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
      day: input.day ?? "",
      isTodo: true,
      remindAt: null,
      reminderFiredAt: null,
      completedAt: null,
      completedBy: null,
      threadId: null,
      mentionThreadIds: [],
      autoComplete: true,
      createdAt: now,
      updatedAt: now,
    } satisfies Todo);
  const { completed, id: _id, ...fields } = input;
  const todo: Todo = {
    ...base,
    ...fields,
    ...(completed === undefined && fields.isTodo !== false
      ? {}
      : completed === true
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

async function addLine(
  screen: { getByRole: (...args: never[]) => unknown; container: HTMLElement },
  text: string,
) {
  const count = inputs(screen.container).length;
  await userEvent.click(
    (screen.getByRole as (role: string, options: { name: string }) => HTMLElement)("button", {
      name: "Add a line",
    }),
  );
  await vi.waitFor(() => expect(inputs(screen.container)).toHaveLength(count + 1));
  await vi.waitFor(() => expect(document.activeElement).toBe(inputs(screen.container).at(-1)));
  await userEvent.keyboard(text);
}

async function writeOutline(
  screen: { getByRole: (...args: never[]) => unknown; container: HTMLElement },
  keys: string,
) {
  await addLine(screen, "Plan");
  await userEvent.keyboard(keys);
}

const seedTodo = (id: string, overrides: Partial<Todo>): ScopedTodo => ({
  environmentId: EnvironmentId.make("home"),
  todo: {
    id: TodoId.make(id),
    parentId: null,
    orderKey: "n",
    text: id,
    notes: null,
    projectId: null,
    day: "2020-01-01",
    isTodo: true,
    remindAt: null,
    reminderFiredAt: null,
    completedAt: null,
    completedBy: null,
    threadId: null,
    mentionThreadIds: [],
    autoComplete: true,
    createdAt: "2020-01-01T09:00:00.000Z",
    updatedAt: "2020-01-01T09:00:00.000Z",
    ...overrides,
  },
});

const textsAndParents = () => {
  const byId = new Map(testState.todos.map(({ todo }) => [todo.id, todo]));
  return testState.todos
    .map(({ todo }) => [todo.text, todo.parentId === null ? null : byId.get(todo.parentId)?.text])
    .toSorted((left, right) => String(left[0]).localeCompare(String(right[0])));
};

describe("TodosPage outline editing", () => {
  it("writes a three-level outline and checks off the leaf without leaving the keyboard", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    testState.todos = [];
    refreshView();
    await using screen = await render(<TodosPage />, { router: "/todos" });

    await addLine(screen as never, "Plan");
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

  it("moves, outdents and deletes with undo from the keyboard", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    testState.todos = [];
    testState.deleted = [];
    refreshView();
    await using screen = await render(
      <ToastProvider>
        <TodosPage />
      </ToastProvider>,
      { router: "/todos" },
    );

    await writeOutline(screen as never, "{Enter}A{Tab}{Enter}B");
    await vi.waitFor(() => expect(inputs(screen.container)).toHaveLength(3));
    expect(inputs(screen.container).map((input) => input.value)).toEqual(["Plan", "A", "B"]);

    await userEvent.keyboard("{Control>}{Shift>}{ArrowUp}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(inputs(screen.container).map((input) => input.value)).toEqual(["Plan", "B", "A"]),
    );
    expect(document.activeElement).toBe(inputs(screen.container)[1]);

    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await vi.waitFor(() =>
      expect(textsAndParents()).toEqual([
        ["A", "Plan"],
        ["B", null],
        ["Plan", null],
      ]),
    );

    await userEvent.click(inputs(screen.container)[0]!);
    await userEvent.keyboard("{Control>}{Shift>}{Backspace}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(inputs(screen.container).map((input) => input.value)).toEqual(["B"]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await vi.waitFor(() =>
      expect(inputs(screen.container).map((input) => input.value)).toEqual(["Plan", "A", "B"]),
    );
  });

  it("lists open to-dos from earlier days on today's page and moves one to today", async () => {
    testState.todos = [
      seedTodo("open", { text: "Call the bank" }),
      seedTodo("done", {
        text: "Pay rent",
        completedAt: "2020-01-01T10:00:00.000Z",
        completedBy: "user",
      }),
    ];
    refreshView();
    await using screen = await render(<TodosPage />, { router: "/todos" });

    const leftovers = screen.getByRole("region", { name: "Left over from earlier days" });
    await expect.element(leftovers.getByText("Call the bank")).toBeVisible();
    await expect.element(leftovers.getByText("Pay rent")).not.toBeInTheDocument();
    expect(inputs(screen.container)).toHaveLength(0);

    await userEvent.click(leftovers.getByRole("button", { name: "Move to today" }));
    await vi.waitFor(() =>
      expect(inputs(screen.container).map((input) => input.value)).toEqual(["Call the bank"]),
    );
    await expect.element(leftovers).not.toBeInTheDocument();
  });

  it("shows a reminder set in a year before 1000 instead of crashing the page", async () => {
    const today = DateTime.formatIsoDate(
      DateTime.setZone(DateTime.nowUnsafe(), DateTime.zoneMakeLocal()),
    );
    testState.todos = [
      seedTodo("old", { text: "Old reminder", day: today, remindAt: "0005-12-07T12:02:00.000Z" }),
    ];
    refreshView();
    await using screen = await render(<TodosPage />, { router: "/todos" });

    await expect.element(screen.getByText(/Dec 7, 5/)).toBeVisible();
  });

  it("turns a to-do with subtasks into a thread draft and links it", async () => {
    testState.todos = [];
    testState.openedThreads = [];
    testState.projects = [
      { environmentId: EnvironmentId.make("home"), id: "project-1", title: "Site" },
    ];
    refreshView();
    await using screen = await render(<TodosPage />, { router: "/todos" });

    await writeOutline(screen as never, "{Enter}Write tests{Tab}");
    await vi.waitFor(() => expect(inputs(screen.container)).toHaveLength(2));
    await userEvent.hover(inputs(screen.container)[0]!);
    await userEvent.click(screen.getByRole("button", { name: "Turn into a thread" }).first());

    const dialog = page.getByRole("dialog");
    const prompt = dialog.getByRole("textbox", { name: "Prompt" });
    await expect.element(prompt).toHaveValue("Plan\n\n- [ ] Write tests");
    // base-ui's inert layer defeats Playwright's hit test here; the real click is checked live.
    (dialog.getByRole("button", { name: "Open thread draft" }).element() as HTMLElement).click();

    await vi.waitFor(() =>
      expect(testState.todos.find(({ todo }) => todo.text === "Plan")?.todo).toMatchObject({
        threadId: "thread-1",
        projectId: "project-1",
      }),
    );
    expect(testState.openedThreads).toEqual([
      { projectId: "project-1", prompt: "Plan\n\n- [ ] Write tests" },
    ]);
  });
});
