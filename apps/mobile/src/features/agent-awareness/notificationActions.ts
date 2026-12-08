import {
  CommandId,
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
  type ProviderApprovalDecision,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import * as Notifications from "expo-notifications";
import { randomUUID } from "expo-crypto";
import { msg } from "gt-react-native";
import { Platform } from "react-native";

import { m } from "../../i18n/messages";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";

/**
 * Lock-screen quick actions on direct-push alerts. `T3_APPROVAL` answers a pending runtime
 * request through the environment's authenticated channel; `T3_THREAD_REPLY` dispatches the
 * typed text as a user message on the thread. Both run without opening the app.
 */
export const APPROVAL_NOTIFICATION_CATEGORY = "T3_APPROVAL";
export const THREAD_REPLY_NOTIFICATION_CATEGORY = "T3_THREAD_REPLY";
export const APPROVAL_ALLOW_ACTION = "T3_APPROVAL_ALLOW";
export const APPROVAL_DENY_ACTION = "T3_APPROVAL_DENY";
export const THREAD_REPLY_ACTION = "T3_THREAD_REPLY_SEND";

const ACTION_IDENTIFIERS = new Set([
  APPROVAL_ALLOW_ACTION,
  APPROVAL_DENY_ACTION,
  THREAD_REPLY_ACTION,
]);

export function isAgentNotificationActionIdentifier(identifier: string): boolean {
  return ACTION_IDENTIFIERS.has(identifier);
}

export function installNotificationActionCategories(): void {
  if (Platform.OS !== "ios") return;
  void Notifications.setNotificationCategoryAsync(APPROVAL_NOTIFICATION_CATEGORY, [
    {
      identifier: APPROVAL_ALLOW_ACTION,
      buttonTitle: m(msg("Allow Once")),
      options: { opensAppToForeground: false },
    },
    {
      identifier: APPROVAL_DENY_ACTION,
      buttonTitle: m(msg("Deny")),
      options: { isDestructive: true, opensAppToForeground: false },
    },
  ]).catch((error: unknown) => {
    console.warn("[notifications] failed to register approval actions", error);
  });
  void Notifications.setNotificationCategoryAsync(THREAD_REPLY_NOTIFICATION_CATEGORY, [
    {
      identifier: THREAD_REPLY_ACTION,
      buttonTitle: m(msg("Reply")),
      textInput: {
        submitButtonTitle: m(msg("Send")),
        placeholder: m(msg("Reply…")),
      },
      options: { opensAppToForeground: false },
    },
  ]).catch((error: unknown) => {
    console.warn("[notifications] failed to register reply actions", error);
  });
}

export interface AgentNotificationContext {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId | null;
}

function readNotificationContext(response: {
  readonly notification: { readonly request: { readonly content: { readonly data?: unknown } } };
}): AgentNotificationContext | null {
  const raw = response.notification.request.content.data;
  const data = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const environmentId = data.environmentId;
  const threadId = data.threadId;
  if (typeof environmentId !== "string" || typeof threadId !== "string") return null;
  const requestId = data.requestId;
  return {
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make(threadId),
    requestId: typeof requestId === "string" ? RuntimeRequestId.make(requestId) : null,
  };
}

interface NotificationActionDeps {
  readonly respondToApproval: (
    context: AgentNotificationContext,
    decision: ProviderApprovalDecision,
  ) => Promise<boolean>;
  readonly dispatchQuickReply: (
    context: AgentNotificationContext,
    text: string,
  ) => Promise<boolean>;
  readonly dismissNotification: (identifier: string) => Promise<void>;
}

/**
 * Answers a quick-action tap. Returns true once handled (the caller then skips deep-link routing);
 * a failed dispatch falls through to navigation so the user can answer in the thread instead.
 */
async function handleActionWithDeps(
  response: Notifications.NotificationResponse,
  deps: NotificationActionDeps,
): Promise<boolean> {
  const actionIdentifier = response.actionIdentifier;
  if (!isAgentNotificationActionIdentifier(actionIdentifier)) return false;
  const context = readNotificationContext(response);
  if (context === null) {
    console.warn("[notifications] action dropped; missing environment or thread");
    return false;
  }
  const handled =
    actionIdentifier === APPROVAL_ALLOW_ACTION
      ? await deps.respondToApproval(context, "accept")
      : actionIdentifier === APPROVAL_DENY_ACTION
        ? await deps.respondToApproval(context, "decline")
        : await deps.dispatchQuickReply(context, response.userText?.trim() ?? "");
  if (!handled) return false;
  await deps.dismissNotification(response.notification.request.identifier);
  return true;
}

/**
 * Retires a delivered alert the host marked read elsewhere. The retire push arrives as
 * `content-available`; `dismissNotificationAsync` keys on the collapse id, which APNs reports
 * back as the request identifier.
 */
async function retireWithDeps(
  data: unknown,
  dismiss: NotificationActionDeps["dismissNotification"],
): Promise<boolean> {
  if (typeof data !== "object" || data === null) return false;
  const payload = data as Record<string, unknown>;
  if (payload.retire !== true) return false;
  const collapseId = payload.collapseId;
  if (typeof collapseId === "string" && collapseId.length > 0) {
    await dismiss(collapseId);
  }
  return true;
}

// The injected seams above keep the command routing testable; below is the real wiring through
// the environment's authenticated command channel and the notification center.

type AtomCommandRunner<W, A, E> = {
  readonly run: (registry: AtomRegistry.AtomRegistry, input: W) => Effect.Effect<A, E>;
};

async function runCommand<W, A, E>(
  command: AtomCommandRunner<W, A, E>,
  input: W,
): Promise<AsyncResult.AsyncResult<A, E>> {
  return runtime.runPromise(
    command.run(appAtomRegistry, input).pipe(Effect.exit, Effect.map(AsyncResult.fromExit)),
  );
}

async function respondToApproval(
  context: AgentNotificationContext,
  decision: ProviderApprovalDecision,
): Promise<boolean> {
  if (context.requestId === null) return false;
  const result = await runCommand(threadEnvironment.respondToApproval, {
    environmentId: context.environmentId,
    input: {
      commandId: CommandId.make(randomUUID()),
      creationSource: "mobile",
      threadId: context.threadId,
      requestId: context.requestId,
      decision,
    },
  });
  if (AsyncResult.isFailure(result)) {
    console.warn("[notifications] approval response failed", result);
    return false;
  }
  return true;
}

function threadRuntimeDefaults(context: AgentNotificationContext) {
  const shells = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
  const shell = shells.find(
    (entry) => entry.id === context.threadId && entry.environmentId === context.environmentId,
  );
  return shell === undefined
    ? null
    : { runtimeMode: shell.runtimeMode, interactionMode: shell.interactionMode };
}

async function dispatchQuickReply(
  context: AgentNotificationContext,
  text: string,
): Promise<boolean> {
  const defaults = threadRuntimeDefaults(context);
  if (defaults === null) return false;
  const result = await runCommand(threadEnvironment.startTurn, {
    environmentId: context.environmentId,
    input: {
      commandId: CommandId.make(randomUUID()),
      creationSource: "mobile",
      threadId: context.threadId,
      message: {
        messageId: MessageId.make(randomUUID()),
        role: "user" as const,
        text,
        attachments: [],
      },
      runtimeMode: defaults.runtimeMode,
      interactionMode: defaults.interactionMode,
      resendAfterSocketLoss: true,
    },
  });
  if (AsyncResult.isFailure(result)) {
    console.warn("[notifications] quick reply failed", result);
    return false;
  }
  return true;
}

const liveDeps: NotificationActionDeps = {
  respondToApproval,
  dispatchQuickReply,
  dismissNotification: (identifier) =>
    Notifications.dismissNotificationAsync(identifier).catch(() => undefined),
};

export function handleNotificationActionResponse(
  response: Notifications.NotificationResponse,
): Promise<boolean> {
  return handleActionWithDeps(response, liveDeps);
}

export function retireNotificationFromPushData(data: unknown): Promise<boolean> {
  return retireWithDeps(data, liveDeps.dismissNotification);
}

/** @internal Visible for tests. */
export const __testing = { handleActionWithDeps, retireWithDeps };
