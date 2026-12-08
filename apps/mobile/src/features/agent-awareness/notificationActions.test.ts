import type { NotificationResponse } from "expo-notifications";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  APPROVAL_ALLOW_ACTION,
  APPROVAL_DENY_ACTION,
  THREAD_REPLY_ACTION,
  __testing,
  isAgentNotificationActionIdentifier,
} from "./notificationActions";

vi.mock("expo-notifications", () => ({}));
vi.mock("expo-crypto", () => ({ randomUUID: vi.fn(() => "uuid-1") }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("../../lib/runtime", () => ({ runtime: { runPromise: vi.fn() } }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: vi.fn() } }));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellsAtom: Symbol("shells") },
  threadEnvironment: { respondToApproval: {}, startTurn: {} },
}));

function actionResponse(
  actionIdentifier: string,
  data: Record<string, unknown>,
  userText?: string,
): NotificationResponse {
  return {
    actionIdentifier,
    userText,
    notification: {
      request: {
        identifier: "req:req-1",
        content: { data },
      },
    },
  } as NotificationResponse;
}

const DATA = { environmentId: "env-1", threadId: "thread-1", requestId: "req-1" };

describe("notification actions", () => {
  it("answers allow and deny through the approval channel and dismisses the alert", async () => {
    const respondToApproval = vi.fn(() => Promise.resolve(true));
    const dispatchQuickReply = vi.fn(() => Promise.resolve(true));
    const dismissNotification = vi.fn(() => Promise.resolve());
    const deps = { respondToApproval, dispatchQuickReply, dismissNotification };

    await expect(
      __testing.handleActionWithDeps(actionResponse(APPROVAL_ALLOW_ACTION, DATA), deps),
    ).resolves.toBe(true);
    expect(respondToApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: "env-1",
        threadId: "thread-1",
        requestId: "req-1",
      }),
      "accept",
    );
    expect(dismissNotification).toHaveBeenCalledWith("req:req-1");

    await expect(
      __testing.handleActionWithDeps(actionResponse(APPROVAL_DENY_ACTION, DATA), deps),
    ).resolves.toBe(true);
    expect(respondToApproval).toHaveBeenLastCalledWith(expect.anything(), "decline");
  });

  it("sends the typed text as a quick reply", async () => {
    const dispatchQuickReply = vi.fn(() => Promise.resolve(true));
    const dismissNotification = vi.fn(() => Promise.resolve());
    const deps = {
      respondToApproval: vi.fn(),
      dispatchQuickReply,
      dismissNotification,
    };
    await expect(
      __testing.handleActionWithDeps(
        actionResponse(THREAD_REPLY_ACTION, DATA, "  looks good, ship it  "),
        deps,
      ),
    ).resolves.toBe(true);
    expect(dispatchQuickReply).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "thread-1" }),
      "looks good, ship it",
    );
    expect(dismissNotification).toHaveBeenCalledOnce();
  });

  it("falls back to navigation when the dispatch fails or the context is missing", async () => {
    const deps = {
      respondToApproval: vi.fn(() => Promise.resolve(false)),
      dispatchQuickReply: vi.fn(() => Promise.resolve(true)),
      dismissNotification: vi.fn(),
    };
    await expect(
      __testing.handleActionWithDeps(actionResponse(APPROVAL_ALLOW_ACTION, DATA), deps),
    ).resolves.toBe(false);
    expect(deps.dismissNotification).not.toHaveBeenCalled();

    await expect(
      __testing.handleActionWithDeps(
        actionResponse(APPROVAL_ALLOW_ACTION, { environmentId: "env-1" }),
        deps,
      ),
    ).resolves.toBe(false);
  });

  it("ignores non-action identifiers", async () => {
    expect(isAgentNotificationActionIdentifier("expo.modules.notifications.actions.DEFAULT")).toBe(
      false,
    );
    await expect(
      __testing.handleActionWithDeps(
        actionResponse("expo.modules.notifications.actions.DEFAULT", DATA),
        {
          respondToApproval: vi.fn(),
          dispatchQuickReply: vi.fn(),
          dismissNotification: vi.fn(),
        },
      ),
    ).resolves.toBe(false);
  });
});

describe("retireNotificationFromPushData", () => {
  it("dismisses by collapse id on a retire push and ignores other payloads", async () => {
    const dismiss = vi.fn(() => Promise.resolve());
    await expect(
      __testing.retireWithDeps({ retire: true, collapseId: "req:req-1" }, dismiss),
    ).resolves.toBe(true);
    expect(dismiss).toHaveBeenCalledWith("req:req-1");

    await expect(__testing.retireWithDeps({ retire: true }, dismiss)).resolves.toBe(true);
    await expect(__testing.retireWithDeps({ environmentId: "env-1" }, dismiss)).resolves.toBe(
      false,
    );
    await expect(__testing.retireWithDeps(null, dismiss)).resolves.toBe(false);
    expect(dismiss).toHaveBeenCalledOnce();
  });
});
