import { stripTodoInlineMentions } from "@t3tools/client-runtime/state/todoMention";
import { todoKey } from "@t3tools/client-runtime/state/todoOutline";
import { upcomingReminders } from "@t3tools/client-runtime/state/todoReminders";
import type { ScopedTodo } from "@t3tools/client-runtime/state/todos";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Notifications from "expo-notifications";
import { msg } from "gt-react-native";
import { Platform } from "react-native";

import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { todoEnvironment } from "../../state/todos";

const IDENTIFIER_PREFIX = "todo-reminder:";
/** The data key a reminder's notification carries, so a tap can open the To-dos tab. */
export const TODO_REMINDER_DATA_KEY = "todoReminder";

/**
 * Schedules every upcoming reminder as a local notification, so the phone rings at the
 * reminder's time even with the app closed and no push from the server.
 */
export function installTodoReminderNotifications(): () => void {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return () => undefined;
  let latest: ReadonlyArray<ScopedTodo> = [];
  let syncing: Promise<void> = Promise.resolve();
  const sync = () => {
    syncing = syncing.then(() => syncScheduled(latest)).catch(() => undefined);
  };

  let unsubscribeTodos = () => {};
  const watch = (environmentIds: ReadonlyArray<EnvironmentId>) => {
    unsubscribeTodos();
    unsubscribeTodos = appAtomRegistry.subscribe(
      todoEnvironment.acrossEnvironments(environmentIds),
      (view) => {
        // A list still loading would cancel reminders it has not seen yet.
        if (view.waiting) return;
        latest = view.todos;
        sync();
      },
      { immediate: true },
    );
  };
  const unsubscribeEnvironments = appAtomRegistry.subscribe(
    environmentPresentations.presentationsAtom,
    (presentations) => watch([...presentations.keys()]),
    { immediate: true },
  );
  return () => {
    unsubscribeEnvironments();
    unsubscribeTodos();
  };
}

async function syncScheduled(todos: ReadonlyArray<ScopedTodo>): Promise<void> {
  if (!(await Notifications.getPermissionsAsync()).granted) return;
  const wanted = new Map<string, { readonly key: string; readonly scoped: ScopedTodo }>(
    upcomingReminders(todos, new Date().toISOString()).map((scoped) => {
      const key = todoKey(scoped.environmentId, scoped.todo.id);
      return [`${IDENTIFIER_PREFIX}${key}`, { key, scoped }];
    }),
  );
  const scheduled = await Notifications.getAllScheduledNotificationsAsync();
  const current = new Map<string, string>();
  for (const request of scheduled) {
    if (!request.identifier.startsWith(IDENTIFIER_PREFIX)) continue;
    const signature = request.content.data?.signature;
    current.set(request.identifier, typeof signature === "string" ? signature : "");
  }
  for (const [identifier, signature] of current) {
    const next = wanted.get(identifier);
    if (next === undefined || signatureOf(next.scoped) !== signature) {
      await Notifications.cancelScheduledNotificationAsync(identifier);
      current.delete(identifier);
    }
  }
  for (const [identifier, { key, scoped }] of wanted) {
    if (current.has(identifier)) continue;
    await Notifications.scheduleNotificationAsync({
      identifier,
      content: {
        title: m(msg("To-do reminder")),
        body: stripTodoInlineMentions(scoped.todo.text),
        data: { [TODO_REMINDER_DATA_KEY]: key, signature: signatureOf(scoped) },
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: new Date(scoped.todo.remindAt ?? 0),
        ...(Platform.OS === "android" ? { channelId: "agent-alerts" } : {}),
      },
    });
  }
}

const signatureOf = (scoped: ScopedTodo) =>
  `${scoped.todo.remindAt}|${stripTodoInlineMentions(scoped.todo.text)}`;
