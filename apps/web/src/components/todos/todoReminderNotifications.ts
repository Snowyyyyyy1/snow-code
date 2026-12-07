import { stripTodoInlineMentions } from "@t3tools/client-runtime/state/todoMention";
import { todoKey } from "@t3tools/client-runtime/state/todoOutline";
import { createTodoReminderTracker } from "@t3tools/client-runtime/state/todoReminders";
import type { ScopedTodo } from "@t3tools/client-runtime/state/todos";
import type { EnvironmentId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";
import type { AtomRegistry } from "effect/reactivity";

import { m } from "../../i18n/messages";
import { environmentSummaries } from "../../state/presentation";
import { todoEnvironment } from "../../state/todos";
import { toastManager } from "../ui/toast";

/**
 * Shows a reminder when the server fires one: a toast while the window has focus, otherwise a
 * desktop notification. Either opens the to-do list on that to-do. The user asked for each
 * reminder, so the thread notification settings do not silence it.
 */
export function startTodoReminderNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const tracker = createTodoReminderTracker();
  const open = (scoped: ScopedTodo) =>
    void router.navigate({
      to: "/todos",
      search: { day: scoped.todo.day, todo: todoKey(scoped.environmentId, scoped.todo.id) },
    });
  const notify = (scoped: ScopedTodo) => {
    const title = m(msg("To-do reminder"));
    const body = stripTodoInlineMentions(scoped.todo.text);
    if (document.visibilityState === "visible" && document.hasFocus()) {
      const toastId = toastManager.add({
        type: "info",
        title,
        description: body,
        actionProps: {
          children: m(msg("Open to-do")),
          onClick: () => {
            toastManager.close(toastId);
            open(scoped);
          },
        },
      });
      return;
    }
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    try {
      const notification = new Notification(title, {
        body,
        tag: `todo-reminder:${todoKey(scoped.environmentId, scoped.todo.id)}`,
      });
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        open(scoped);
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  let unsubscribeTodos = () => {};
  const watch = (environmentIds: ReadonlyArray<EnvironmentId>) => {
    unsubscribeTodos();
    unsubscribeTodos = registry.subscribe(
      todoEnvironment.acrossEnvironments(environmentIds),
      (view) => {
        for (const scoped of tracker.observe(view.todos)) notify(scoped);
      },
      { immediate: true },
    );
  };
  const unsubscribeEnvironments = registry.subscribe(
    environmentSummaries.connectedEnvironmentIdsAtom,
    watch,
    { immediate: true },
  );
  return () => {
    unsubscribeEnvironments();
    unsubscribeTodos();
  };
}
