import { todoKey } from "@t3tools/client-runtime/state/todoOutline";
import { createTodoReminderTracker } from "@t3tools/client-runtime/state/todoReminders";
import type { ScopedTodo } from "@t3tools/client-runtime/state/todos";
import type { EnvironmentId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";
import type { AtomRegistry } from "effect/reactivity";

import { getClientSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { environmentSummaries } from "../../state/presentation";
import { todoEnvironment } from "../../state/todos";
import { hasDesktopNotifications } from "../../threadNotifications";
import { toastManager } from "../ui/toast";

/**
 * Shows a reminder when the server fires one: a toast while the window has focus, otherwise a
 * desktop notification. Either opens the to-do list on that to-do.
 */
export function startTodoReminderNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const tracker = createTodoReminderTracker();
  const open = (scoped: ScopedTodo) =>
    void router.navigate({
      to: "/todos",
      search: { view: "all", todo: todoKey(scoped.environmentId, scoped.todo.id) },
    });
  const notify = (scoped: ScopedTodo) => {
    const title = m(msg("To-do reminder"));
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    if (document.visibilityState === "visible" && document.hasFocus()) {
      if (!inAppNotificationsEnabled) return;
      const toastId = toastManager.add({
        type: "info",
        title,
        description: scoped.todo.text,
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
    if (
      !hasDesktopNotifications(notificationMode) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    ) {
      return;
    }
    try {
      const notification = new Notification(title, {
        body: scoped.todo.text,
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
