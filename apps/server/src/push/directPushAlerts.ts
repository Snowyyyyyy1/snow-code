import type { RelayAgentActivityState } from "@t3tools/contracts/relay";

import type { PushGatewayAlert } from "@t3tools/contracts";

// A completion published long after it happened (a restart catch-up, a confirmation hold that
// outlived the network) is news the phone already missed; it does not buzz.
const TERMINAL_ALERT_FRESHNESS_MS = 2 * 60 * 1_000;
const REPLY_PREVIEW_MAX_LENGTH = 300;

export interface DirectPushAlertInput {
  /** The phase last published for this thread; `undefined` when this process has not seen one. */
  readonly previousPhase: RelayAgentActivityState["phase"] | null | undefined;
  readonly state: RelayAgentActivityState | null;
  readonly nowMs: number;
  /** The thread's bot, when it is a bot's thread. */
  readonly botName: string | null;
  /** The thread's latest visible assistant message. */
  readonly replyText: string | null;
}

function preview(text: string | null): string | null {
  const collapsed = text?.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.length <= REPLY_PREVIEW_MAX_LENGTH
    ? collapsed
    : `${collapsed.slice(0, REPLY_PREVIEW_MAX_LENGTH - 1).trimEnd()}…`;
}

function alertFor(state: RelayAgentActivityState, title: string, body: string): PushGatewayAlert {
  return {
    title,
    body,
    environmentId: state.environmentId,
    threadId: state.threadId,
    deepLink: state.deepLink,
  };
}

/**
 * One alert per move into approval, input, completion or failure. A bot's finished turn reads as
 * the bot's reply. An attention phase with no earlier phase is a restart replay, not a new wait.
 */
export function directPushAlertFor(input: DirectPushAlertInput): PushGatewayAlert | null {
  const state = input.state;
  if (state === null || state.phase === input.previousPhase) return null;
  const context = `${state.headline} · ${state.projectTitle}`;
  switch (state.phase) {
    case "waiting_for_approval":
    case "waiting_for_input":
      if (input.previousPhase === undefined) return null;
      return alertFor(state, input.botName ?? state.threadTitle, context);
    case "completed":
    case "failed": {
      const updatedAtMs = Date.parse(state.updatedAt);
      if (
        !Number.isFinite(updatedAtMs) ||
        input.nowMs - updatedAtMs > TERMINAL_ALERT_FRESHNESS_MS
      ) {
        return null;
      }
      const reply = state.phase === "completed" ? preview(input.replyText) : null;
      if (input.botName !== null && reply !== null) {
        return alertFor(state, input.botName, reply);
      }
      return alertFor(state, state.threadTitle, reply ?? context);
    }
    case "starting":
    case "running":
    case "stale":
      return null;
  }
}
