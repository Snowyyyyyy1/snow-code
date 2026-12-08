import "~/index.css";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedTodo } from "@t3tools/client-runtime/state/todos";
import {
  encodeInlineTodoMention,
  EnvironmentId,
  ThreadId,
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
    threads: [] as EnvironmentThreadShell[],
    openedThreads: [] as Array<{ projectId: string; prompt: string | undefined }>,
    openedExternalUrls: [] as string[],
    copiedTexts: [] as string[],
    search: {} as Record<string, unknown>,
    searchListeners: new Set<() => void>(),
    setSearch(next: Record<string, unknown>) {
      this.search = next;
      for (const listener of this.searchListeners) listener();
    },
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

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original();
  const React = await import("react");
  return {
    ...actual,
    useSearch: (() =>
      React.useSyncExternalStore(
        (listener) => {
          testState.searchListeners.add(listener);
          return () => testState.searchListeners.delete(listener);
        },
        () => testState.search,
      )) as never,
    useNavigate: (() => (options: { search?: Record<string, unknown> }) => {
      if (options.search !== undefined) {
        testState.setSearch(options.search);
      }
      return Promise.resolve();
    }) as never,
  };
});

vi.mock(import("~/localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({
    shell: {
      openExternal: (url: string) => {
        testState.openedExternalUrls.push(url);
        return Promise.resolve();
      },
    },
  })) as never,
}));

vi.mock(import("~/hooks/useCopyToClipboard"), async (original) => ({
  ...(await original()),
  writeTextToClipboard: (text: string) => {
    testState.copiedTexts.push(text);
    return Promise.resolve(true);
  },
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
    useVisibleThreadShells: (() => testState.threads) as never,
    useQuietThreadShell: ((ref: { environmentId: EnvironmentId; threadId: ThreadId } | null) => {
      if (ref === null) return null;
      return (
        testState.threads.find(
          (shell) => shell.environmentId === ref.environmentId && shell.id === ref.threadId,
        ) ?? null
      );
    }) as never,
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
      isTodo: false,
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
import { getSelectionOffsets, measureCaretRect, readEditableText } from "./todoOutlineCaret";

const rowEls = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLLIElement>("[data-todo-row-key]"),
];

const contentEls = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLDivElement>("[data-todo-content-key]"),
];

const activeEditors = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>("[data-todo-input-key]"),
];

const rowTexts = (container: HTMLElement) =>
  contentEls(container).map((el) => {
    const active = el.querySelector<HTMLElement>("[data-todo-input-key]");
    return readEditableText(active ?? el);
  });

const localToday = () =>
  DateTime.formatIsoDate(DateTime.setZone(DateTime.nowUnsafe(), DateTime.zoneMakeLocal()));

function resetState(
  todos: ScopedTodo[] = [],
  threads: EnvironmentThreadShell[] = [],
  search: Record<string, unknown> = {},
) {
  testState.todos = todos;
  testState.deleted = [];
  testState.projects = [];
  testState.threads = threads;
  testState.openedThreads = [];
  testState.openedExternalUrls = [];
  testState.copiedTexts = [];
  testState.setSearch(search);
  refreshView();
}

async function addLine(
  screen: { getByRole: (...args: never[]) => unknown; container: HTMLElement },
  text: string,
) {
  const count = rowEls(screen.container).length;
  const blankArea = screen.container.querySelector<HTMLElement>("[data-todo-blank-area]")!;
  blankArea.dispatchEvent(
    new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }),
  );
  await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(count + 1));
  await vi.waitFor(() => {
    const editor = activeEditors(screen.container)[0];
    expect(editor).toBeDefined();
    expect(document.activeElement).toBe(editor);
  });
  if (text !== "") await userEvent.keyboard(text);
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

const seedThread = (id: string, title: string): EnvironmentThreadShell =>
  ({
    environmentId: EnvironmentId.make("home"),
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-04T09:00:00.000Z",
    deletedAt: null,
    archivedAt: null,
    latestUserMessageAt: null,
    opens: null,
    snoozedUntil: null,
    settledAt: null,
    unread: false,
    session: null,
    latestTurn: null,
    pendingApprovals: [],
    pendingUserInputs: [],
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
    },
  }) as unknown as EnvironmentThreadShell;

const textsAndParents = () => {
  const byId = new Map(testState.todos.map(({ todo }) => [todo.id, todo]));
  return testState.todos
    .map(({ todo }) => [todo.text, todo.parentId === null ? null : byId.get(todo.parentId)?.text])
    .toSorted((left, right) => String(left[0]).localeCompare(String(right[0])));
};

describe("TodosPage outline editing", () => {
  it("writes a three-level outline and checks off the leaf without leaving the keyboard", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    resetState();
    await using screen = await render(<TodosPage />, { router: "/todos" });

    await addLine(screen as never, "Plan");
    expect(rowTexts(screen.container)).toEqual(["Plan"]);
    expect(activeEditors(screen.container)).toHaveLength(1);
    expect(document.activeElement).toBe(activeEditors(screen.container)[0]);

    await userEvent.keyboard("{Enter}First{Tab}{Enter}Second{Tab}");
    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(3));

    expect(rowTexts(screen.container)).toEqual(["Plan", "First", "Second"]);
    expect(activeEditors(screen.container)).toHaveLength(1);
    const byText = new Map(testState.todos.map(({ todo }) => [todo.text, todo]));
    const plan = byText.get("Plan")!;
    const first = byText.get("First")!;
    const second = byText.get("Second")!;
    expect(first.parentId).toBe(plan.id);
    expect(second.parentId).toBe(first.id);
    expect(activeEditors(screen.container)[0]?.dataset.todoInputKey).toBe(
      rowEls(screen.container)[2]?.dataset.todoRowKey,
    );

    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await vi.waitFor(() =>
      expect(testState.todos.find(({ todo }) => todo.text === "Second")?.todo.isTodo).toBe(true),
    );
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await vi.waitFor(() =>
      expect(
        testState.todos.find(({ todo }) => todo.text === "Second")?.todo.completedAt,
      ).not.toBeNull(),
    );
  });

  it("creates plain notes by default and converts typed checkbox syntax into a to-do", async () => {
    resetState();
    await using screen = await render(<TodosPage />, { router: "/todos" });

    await addLine(screen as never, "Plain note");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(2));
    expect(testState.todos.find(({ todo }) => todo.text === "Plain note")?.todo.isTodo).toBe(false);
    expect(rowEls(screen.container)[0]?.querySelector('[role="checkbox"]')).toBeNull();
    expect(testState.todos.every(({ todo }) => !todo.isTodo)).toBe(true);

    await userEvent.keyboard("[[ ] ");
    await vi.waitFor(() =>
      expect(testState.todos.some(({ todo }) => todo.text === "" && todo.isTodo)).toBe(true),
    );
    expect(readEditableText(activeEditors(screen.container)[0]!)).toBe("");
    await userEvent.keyboard("Task from syntax");
    expect(readEditableText(activeEditors(screen.container)[0]!)).toBe("Task from syntax");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      const converted = testState.todos.find(({ todo }) => todo.text === "Task from syntax");
      expect(converted?.todo.isTodo).toBe(true);
    });
    expect(rowEls(screen.container)[1]?.querySelector('[role="checkbox"]')).not.toBeNull();
  });

  it("renders inactive rows as pure DOM, keeps active row frameless without gray highlight, and activates at clicked character", async () => {
    const today = localToday();
    resetState([
      seedTodo("a", { text: "Alpha beta gamma", day: today, orderKey: "b" }),
      seedTodo("b", { text: "Second line here", day: today, orderKey: "c" }),
    ]);
    await using screen = await render(<TodosPage />, { router: "/todos" });

    // Inactive rows use pure DOM with no text <input> or contentEditable editors mounted.
    expect(screen.container.querySelectorAll('ol input:not([type="checkbox"])')).toHaveLength(0);
    expect(activeEditors(screen.container)).toHaveLength(0);

    const firstRow = rowEls(screen.container)[0]!;
    const firstContent = contentEls(screen.container)[0]!;
    const inactiveHeight = firstRow.getBoundingClientRect().height;
    const inactiveBg = getComputedStyle(firstRow).backgroundColor;

    // Locate the bounding box of character index 6 ('b' in "beta") in the inactive text node.
    const textNode = firstContent.firstChild as Text;
    const charRange = document.createRange();
    charRange.setStart(textNode, 6);
    charRange.setEnd(textNode, 7);
    const charRect = charRange.getBoundingClientRect();

    firstContent.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        clientX: charRect.left + 1,
        clientY: charRect.top + charRect.height / 2,
      }),
    );
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

    await vi.waitFor(() => expect(activeEditors(screen.container)).toHaveLength(1));
    const editor = activeEditors(screen.container)[0]!;
    expect(document.activeElement).toBe(editor);
    expect(editor.tagName).not.toBe("INPUT");

    // Caret lands right at the clicked character.
    const offsets = getSelectionOffsets(editor);
    expect(offsets).not.toBeNull();
    expect(offsets?.collapsed).toBe(true);
    expect(offsets?.start).toBeGreaterThanOrEqual(5);
    expect(offsets?.start).toBeLessThanOrEqual(7);

    // Zero focus ring, zero border, zero gray fill jump, and zero vertical jump.
    const editorStyle = getComputedStyle(editor);
    const activeRowStyle = getComputedStyle(firstRow);
    expect(editorStyle.boxShadow).toBe("none");
    expect(editorStyle.outlineStyle).toBe("none");
    expect(activeRowStyle.backgroundColor).toBe(inactiveBg);
    expect(Math.abs(firstRow.getBoundingClientRect().height - inactiveHeight)).toBeLessThanOrEqual(
      1,
    );
  });

  it("wraps long text across visual lines and preserves goalX when moving across rows with ArrowUp/ArrowDown", async () => {
    const today = localToday();
    const longText =
      "This is a deliberately long outline item that must wrap onto multiple visual lines inside a narrow container without horizontal scrolling.";
    resetState([
      seedTodo("top", { text: "Top row alignment text", day: today, orderKey: "b" }),
      seedTodo("mid", { text: longText, day: today, orderKey: "c" }),
      seedTodo("bot", { text: "Bottom row alignment text", day: today, orderKey: "d" }),
    ]);
    await using screen = await render(
      <div className="w-[520px]">
        <TodosPage />
      </div>,
      { router: "/todos" },
    );

    const midContent = contentEls(screen.container)[1]!;
    const wrappedHeight = midContent.getBoundingClientRect().height;
    // Wrapped multi-line row grows taller than a single 28px line.
    expect(wrappedHeight).toBeGreaterThan(44);

    // Click near the middle of the first row to establish a mid-line X position.
    const topContent = contentEls(screen.container)[0]!;
    const topTextNode = topContent.firstChild as Text;
    const targetRange = document.createRange();
    targetRange.setStart(topTextNode, 14);
    targetRange.setEnd(topTextNode, 15);
    const targetRect = targetRange.getBoundingClientRect();

    topContent.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        clientX: targetRect.left + 1,
        clientY: targetRect.top + targetRect.height / 2,
      }),
    );
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

    await vi.waitFor(() =>
      expect(activeEditors(screen.container)[0]?.dataset.todoInputKey).toBe(
        rowEls(screen.container)[0]?.dataset.todoRowKey,
      ),
    );
    const topX = measureCaretRect(activeEditors(screen.container)[0]!)!.left;

    // ArrowDown jumps to the first visual line of the wrapped middle row near topX.
    await userEvent.keyboard("{ArrowDown}");
    await vi.waitFor(() =>
      expect(activeEditors(screen.container)[0]?.dataset.todoInputKey).toBe(
        rowEls(screen.container)[1]?.dataset.todoRowKey,
      ),
    );
    const midEditor = activeEditors(screen.container)[0]!;
    const midFirstOffset = getSelectionOffsets(midEditor)!.start;
    const midFirstX = measureCaretRect(midEditor)!.left;
    expect(midFirstOffset).toBeGreaterThan(0);
    expect(midFirstOffset).toBeLessThan(longText.length);
    expect(Math.abs(midFirstX - topX)).toBeLessThan(28);

    // Pressing ArrowDown inside a multi-line row stays on the middle row first (moves visual lines).
    await userEvent.keyboard("{ArrowDown}");
    expect(activeEditors(screen.container)[0]?.dataset.todoInputKey).toBe(
      rowEls(screen.container)[1]?.dataset.todoRowKey,
    );

    // Keep pressing ArrowDown until we cross onto the bottom row.
    for (let i = 0; i < 8; i++) {
      if (
        activeEditors(screen.container)[0]?.dataset.todoInputKey ===
        rowEls(screen.container)[2]?.dataset.todoRowKey
      ) {
        break;
      }
      await userEvent.keyboard("{ArrowDown}");
    }
    await vi.waitFor(() =>
      expect(activeEditors(screen.container)[0]?.dataset.todoInputKey).toBe(
        rowEls(screen.container)[2]?.dataset.todoRowKey,
      ),
    );
    const botEditor = activeEditors(screen.container)[0]!;
    const botOffset = getSelectionOffsets(botEditor)!.start;
    const botX = measureCaretRect(botEditor)!.left;
    expect(botOffset).toBeGreaterThan(0);
    expect(botOffset).toBeLessThan("Bottom row alignment text".length);
    expect(Math.abs(botX - topX)).toBeLessThan(28);

    // ArrowUp jumps back to the last visual line of the middle row.
    await userEvent.keyboard("{ArrowUp}");
    await vi.waitFor(() =>
      expect(activeEditors(screen.container)[0]?.dataset.todoInputKey).toBe(
        rowEls(screen.container)[1]?.dataset.todoRowKey,
      ),
    );
    const midLastOffset = getSelectionOffsets(activeEditors(screen.container)[0]!)!.start;
    expect(midLastOffset).toBeGreaterThan(midFirstOffset);
  });

  it("protects Chinese IME composition from splitting rows or committing mentions", async () => {
    const today = localToday();
    resetState(
      [seedTodo("a", { text: "你好", day: today, orderKey: "b" })],
      [seedThread("thread-alpha", "Release plan")],
    );
    await using screen = await render(<TodosPage />, { router: "/todos" });

    // Activate row.
    const content = contentEls(screen.container)[0]!;
    content.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1 }),
    );
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await vi.waitFor(() => expect(activeEditors(screen.container)).toHaveLength(1));
    const editor = activeEditors(screen.container)[0]!;

    // Begin IME composition and press Enter / Backspace while composing.
    editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }),
    );
    expect(rowEls(screen.container)).toHaveLength(1);

    // Finish composition with committed Chinese text.
    editor.textContent = "你好世界";
    editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "世界" }));
    expect(rowTexts(screen.container)).toEqual(["你好世界"]);
    expect(rowEls(screen.container)).toHaveLength(1);

    // After composition ends, Enter splits normally.
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(2));
  });

  it("inserts inline @thread mentions mid-sentence, splits/merges with chips, preserves draft on click, and stays compatible with legacy mentions", async () => {
    const today = localToday();
    resetState(
      [
        seedTodo("a", { text: "先看 ，再改 ", day: today, orderKey: "b" }),
        seedTodo("legacy", {
          text: "Legacy task",
          day: today,
          orderKey: "c",
          mentionThreadIds: [ThreadId.make("thread-rel")],
        }),
      ],
      [seedThread("thread-rel", "Release plan"), seedThread("thread-bug", "Bug triage")],
    );
    await using screen = await render(<TodosPage />, { router: "/todos" });

    // Verify legacy row renders its trailing mention chip without any inline token in text.
    const legacyRow = rowEls(screen.container)[1]!;
    expect(legacyRow.querySelector('[data-todo-legacy-mention-id="thread-rel"]')).not.toBeNull();

    // Click right after "先看 " (character index 3) in row 1 to insert @rel mid-sentence.
    const firstContent = contentEls(screen.container)[0]!;
    const textNode = firstContent.firstChild as Text;
    const range = document.createRange();
    range.setStart(textNode, 3);
    range.setEnd(textNode, 4);
    const rect = range.getBoundingClientRect();
    firstContent.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        clientX: rect.left + 1,
        clientY: rect.top + rect.height / 2,
      }),
    );
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await vi.waitFor(() => expect(activeEditors(screen.container)).toHaveLength(1));

    await userEvent.keyboard("@rel");
    await expect.element(screen.getByRole("listbox", { name: "Mention a thread" })).toBeVisible();
    await userEvent.keyboard("{Enter}");

    const relToken = encodeInlineTodoMention(ThreadId.make("thread-rel"));
    const bugToken = encodeInlineTodoMention(ThreadId.make("thread-bug"));
    await vi.waitFor(() => expect(testState.todos[0]?.todo.text).toBe(`先看 ${relToken}，再改 `));
    expect(testState.todos[0]?.todo.mentionThreadIds).toEqual([ThreadId.make("thread-rel")]);

    // Move right across "，再改 " to the end and insert a second inline mention chip.
    const editor = activeEditors(screen.container)[0]!;
    const inlineChip = editor.querySelector<HTMLElement>(
      '[data-todo-inline-mention-id="thread-rel"]',
    );
    expect(inlineChip).not.toBeNull();
    expect(inlineChip?.getAttribute("contenteditable")).toBe("false");

    await userEvent.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}@bug");
    await expect.element(screen.getByRole("listbox", { name: "Mention a thread" })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(testState.todos[0]?.todo.text).toBe(`先看 ${relToken}，再改 ${bugToken}`),
    );
    expect(testState.todos[0]?.todo.mentionThreadIds).toEqual([
      ThreadId.make("thread-rel"),
      ThreadId.make("thread-bug"),
    ]);

    // Type unsaved text and click the chip link: draft flushes cleanly.
    await userEvent.keyboard("完成");
    const chipLink = editor.querySelector<HTMLAnchorElement>(
      '[data-todo-inline-mention-id="thread-rel"] a',
    )!;
    chipLink.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }),
    );
    chipLink.click();
    await vi.waitFor(() =>
      expect(testState.todos[0]?.todo.text).toBe(`先看 ${relToken}，再改 ${bugToken}完成`),
    );

    // Mid-sentence Enter between chip 1 and chip 2 splits each chip onto its own row, then Backspace merges them back.
    for (let i = 0; i < 6; i++) await userEvent.keyboard("{ArrowLeft}");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(3));
    const firstAfterSplit = testState.todos.find(({ todo }) => todo.id === TodoId.make("a"))!.todo;
    const secondAfterSplit = testState.todos.find(
      ({ todo }) => todo.id !== TodoId.make("a") && todo.id !== TodoId.make("legacy"),
    )!.todo;
    expect(firstAfterSplit.mentionThreadIds).toEqual([ThreadId.make("thread-rel")]);
    expect(secondAfterSplit.mentionThreadIds).toEqual([ThreadId.make("thread-bug")]);

    await userEvent.keyboard("{Backspace}");
    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(2));
    expect(
      testState.todos.find(({ todo }) => todo.id === TodoId.make("a"))?.todo.mentionThreadIds,
    ).toEqual([ThreadId.make("thread-rel"), ThreadId.make("thread-bug")]);

    // Backspace immediately after chip 2 deletes chip 2 atomically; X button deletes chip 1.
    for (let i = 0; i < 6; i++) await userEvent.keyboard("{ArrowRight}");
    await userEvent.keyboard("{Backspace}{Backspace}{Backspace}");
    await vi.waitFor(() =>
      expect(
        testState.todos.find(({ todo }) => todo.id === TodoId.make("a"))?.todo.mentionThreadIds,
      ).toEqual([ThreadId.make("thread-rel")]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove thread mention" }).first());
    await vi.waitFor(() =>
      expect(
        testState.todos.find(({ todo }) => todo.id === TodoId.make("a"))?.todo.mentionThreadIds,
      ).toEqual([]),
    );
  });

  it("renders clickable inline URLs, blocks unsafe schemes, and shows collapsible YouTube and X media embed cards", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const today = localToday();
    resetState([
      seedTodo("url", {
        text: "文档 https://example.com/docs 和 javascript:alert(1)",
        day: today,
        orderKey: "b",
      }),
      seedTodo("yt", {
        text: "看视频 https://youtu.be/dQw4w9WgXcQ?t=45",
        day: today,
        orderKey: "c",
      }),
      seedTodo("x", {
        text: "推文 https://x.com/t3dotgg/status/1899999999999999999",
        day: today,
        orderKey: "d",
      }),
    ]);
    await using screen = await render(<TodosPage />, { router: "/todos" });

    // Inactive row renders safe https link and does not render javascript: as a link.
    const urlRow = rowEls(screen.container)[0]!;
    const anchors = urlRow.querySelectorAll<HTMLAnchorElement>("[data-todo-link]");
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.href).toBe("https://example.com/docs");
    await userEvent.click(anchors[0]!);
    expect(testState.openedExternalUrls).toEqual(["https://example.com/docs"]);
    expect(activeEditors(screen.container)).toHaveLength(0);

    // YouTube embed card renders iframe, supports collapse toggle and open-link button.
    const ytCard = screen.container.querySelector<HTMLElement>(
      '[data-todo-media-embed="youtube:dQw4w9WgXcQ"]',
    )!;
    expect(ytCard).not.toBeNull();
    const ytIframe = ytCard.querySelector<HTMLIFrameElement>("iframe")!;
    expect(ytIframe.src).toBe("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0&start=45");

    await userEvent.click(ytCard.querySelector<HTMLButtonElement>('[aria-label="Hide preview"]')!);
    expect(ytCard.querySelector("iframe")).toBeNull();
    await userEvent.click(ytCard.querySelector<HTMLButtonElement>('[aria-label="Show preview"]')!);
    expect(ytCard.querySelector("iframe")).not.toBeNull();

    // X embed card renders Tweet.html iframe.
    const xCard = screen.container.querySelector<HTMLElement>(
      '[data-todo-media-embed="x:1899999999999999999"]',
    )!;
    expect(xCard).not.toBeNull();
    expect(xCard.querySelector<HTMLIFrameElement>("iframe")?.src).toContain(
      "https://platform.twitter.com/embed/Tweet.html?id=1899999999999999999",
    );
  });

  it("supports row quick menu Add child and Copy link to item, and opens deep links across days and collapsed ancestors", async () => {
    const today = localToday();
    resetState([
      seedTodo("parent", { text: "Parent", day: today, orderKey: "b" }),
      seedTodo("child", {
        text: "Existing child",
        parentId: TodoId.make("parent"),
        day: today,
        orderKey: "b",
      }),
    ]);
    await using screen = await render(
      <ToastProvider>
        <TodosPage />
      </ToastProvider>,
      { router: "/todos" },
    );

    // Collapse parent first, then trigger "Add child" from the row quick menu.
    await userEvent.click(screen.getByRole("button", { name: "Collapse children" }));
    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(1));

    await userEvent.hover(contentEls(screen.container)[0]!);
    await userEvent.click(screen.getByRole("button", { name: "Row actions" }).first());
    await userEvent.click(page.getByRole("menuitem", { name: /Add child/ }));

    // Parent expands automatically and the new child is immediately active and focused.
    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(3));
    expect(activeEditors(screen.container)[0]?.dataset.todoInputKey).toBe(
      rowEls(screen.container)[2]?.dataset.todoRowKey,
    );

    // Copy link to item from the row quick menu.
    await userEvent.hover(contentEls(screen.container)[0]!);
    await userEvent.click(screen.getByRole("button", { name: "Row actions" }).first());
    await userEvent.click(page.getByRole("menuitem", { name: /Copy link/ }));
    await vi.waitFor(() => expect(testState.copiedTexts).toHaveLength(1));
    const copiedUrl = new URL(testState.copiedTexts[0]!);
    expect(copiedUrl.pathname).toBe("/todos");
    expect(copiedUrl.searchParams.get("day")).toBe(today);
    expect(copiedUrl.searchParams.get("todo")).toBe("home|parent");

    // Deep-link opening: target sits on another day under a collapsed parent and outside current zoom.
    const otherDay = "2026-12-01";
    resetState(
      [
        seedTodo("other-parent", { text: "Other day parent", day: otherDay, orderKey: "b" }),
        seedTodo("other-child", {
          text: "Deep linked target",
          parentId: TodoId.make("other-parent"),
          day: otherDay,
          orderKey: "b",
        }),
      ],
      [],
      { day: today, focus: "home|nonexistent", todo: "home|other-child" },
    );
    await screen.rerender(
      <ToastProvider>
        <TodosPage />
      </ToastProvider>,
    );

    await vi.waitFor(() =>
      expect(rowTexts(screen.container)).toEqual(["Other day parent", "Deep linked target"]),
    );
    await vi.waitFor(() =>
      expect(activeEditors(screen.container)[0]?.dataset.todoInputKey).toBe("home|other-child"),
    );
    expect(rowEls(screen.container)[1]?.hasAttribute("data-todo-highlighted")).toBe(true);
  });

  it("switches smoothly into cross-row block selection when dragging across rows, supports undo and multi-line paste, and activates via blank canvas", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const today = localToday();
    resetState([
      seedTodo("a", { text: "First row", day: today, orderKey: "b" }),
      seedTodo("b", { text: "Second row", day: today, orderKey: "c" }),
      seedTodo("c", { text: "Third row", day: today, orderKey: "d" }),
    ]);
    await using screen = await render(<TodosPage />, { router: "/todos" });

    // Drag from row 1 across row 2 into row 3.
    const firstContent = contentEls(screen.container)[0]!;
    const thirdRow = rowEls(screen.container)[2]!;
    const firstRect = firstContent.getBoundingClientRect();
    const thirdRect = thirdRow.getBoundingClientRect();

    firstContent.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        clientX: firstRect.left + 12,
        clientY: firstRect.top + firstRect.height / 2,
      }),
    );
    window.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        buttons: 1,
        clientX: thirdRect.left + 12,
        clientY: thirdRect.top + thirdRect.height / 2,
      }),
    );
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

    await vi.waitFor(() =>
      expect(rowEls(screen.container).map((el) => el.getAttribute("aria-selected"))).toEqual([
        "true",
        "true",
        "true",
      ]),
    );
    await expect.element(screen.getByRole("toolbar", { name: "Selected lines" })).toBeVisible();

    // Escape clears block selection; clicking blank canvas appends and activates a new bottom line.
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(
        rowEls(screen.container).every((el) => el.getAttribute("aria-selected") === "false"),
      ).toBe(true),
    );

    const blankArea = screen.container.querySelector<HTMLElement>("[data-todo-blank-area]")!;
    blankArea.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }),
    );
    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(4));
    await vi.waitFor(() => expect(activeEditors(screen.container)).toHaveLength(1));

    // Multi-line paste creates nested outline lines and Ctrl+Z undoes it.
    const editor = activeEditors(screen.container)[0]!;
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "- Alpha\n  - Beta\n- Gamma");
    editor.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }),
    );

    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(6));
    expect(rowTexts(screen.container).slice(-3)).toEqual(["Alpha", "Beta", "Gamma"]);

    await userEvent.keyboard("{Control>}z{/Control}");
    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(4));

    // Mid-line Enter splits a row and Backspace at start merges it back.
    await userEvent.keyboard("HelloWorld");
    for (let i = 0; i < 5; i++) await userEvent.keyboard("{ArrowLeft}");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(rowTexts(screen.container).slice(-2)).toEqual(["Hello", "World"]),
    );
    await userEvent.keyboard("{Backspace}");
    await vi.waitFor(() => expect(rowTexts(screen.container).at(-1)).toBe("HelloWorld"));
  });

  it("moves, outdents and deletes with undo from the keyboard", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    resetState();
    await using screen = await render(
      <ToastProvider>
        <TodosPage />
      </ToastProvider>,
      { router: "/todos" },
    );

    await writeOutline(screen as never, "{Enter}A{Tab}{Enter}B");
    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(3));
    expect(rowTexts(screen.container)).toEqual(["Plan", "A", "B"]);

    await userEvent.keyboard("{Control>}{Shift>}{ArrowUp}{/Shift}{/Control}");
    await vi.waitFor(() => expect(rowTexts(screen.container)).toEqual(["Plan", "B", "A"]));
    expect(activeEditors(screen.container)[0]?.dataset.todoInputKey).toBe(
      rowEls(screen.container)[1]?.dataset.todoRowKey,
    );

    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await vi.waitFor(() =>
      expect(textsAndParents()).toEqual([
        ["A", "Plan"],
        ["B", null],
        ["Plan", null],
      ]),
    );

    await userEvent.click(contentEls(screen.container)[0]!);
    await vi.waitFor(() =>
      expect(activeEditors(screen.container)[0]?.dataset.todoInputKey).toBe(
        rowEls(screen.container)[0]?.dataset.todoRowKey,
      ),
    );
    await userEvent.keyboard("{Control>}{Shift>}{Backspace}{/Shift}{/Control}");
    await vi.waitFor(() => expect(rowTexts(screen.container)).toEqual(["B"]));
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await vi.waitFor(() => expect(rowTexts(screen.container)).toEqual(["Plan", "A", "B"]));
  });

  it("renders earlier days in the continuous stream and moves an open item to today", async () => {
    resetState([
      seedTodo("open", { text: "Call the bank" }),
      seedTodo("done", {
        text: "Pay rent",
        completedAt: "2020-01-01T10:00:00.000Z",
        completedBy: "user",
      }),
    ]);
    await using screen = await render(<TodosPage />, { router: "/todos" });

    await expect.element(screen.getByText("Call the bank")).toBeVisible();
    await expect.element(screen.getByText("Pay rent")).toBeVisible();
    expect(rowTexts(screen.container)).toEqual(["Pay rent", "Call the bank"]);

    await userEvent.click(
      rowEls(screen.container)[1]!.querySelector("button[aria-label='Row actions']")!,
    );
    await userEvent.click(screen.getByRole("menuitem", { name: /Move to today/ }));
    await vi.waitFor(() =>
      expect(rowTexts(screen.container)).toEqual(["Call the bank", "Pay rent"]),
    );
  });

  it("shows a reminder set in a year before 1000 instead of crashing the page", async () => {
    resetState([
      seedTodo("old", {
        text: "Old reminder",
        day: localToday(),
        remindAt: "0005-12-07T12:02:00.000Z",
      }),
    ]);
    await using screen = await render(<TodosPage />, { router: "/todos" });

    await expect.element(screen.getByText(/Dec 7, 5/)).toBeVisible();
  });

  it("turns a to-do with subtasks into a thread draft and links it", async () => {
    resetState();
    testState.projects = [
      { environmentId: EnvironmentId.make("home"), id: "project-1", title: "Site" },
    ];
    await using screen = await render(<TodosPage />, { router: "/todos" });

    await writeOutline(screen as never, "{Enter}Write tests{Tab}");
    await vi.waitFor(() => expect(rowEls(screen.container)).toHaveLength(2));
    await userEvent.hover(contentEls(screen.container)[0]!);
    await userEvent.click(screen.getByRole("button", { name: "Row actions" }).first());
    await userEvent.click(page.getByRole("menuitem", { name: "Convert to thread", exact: true }));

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
