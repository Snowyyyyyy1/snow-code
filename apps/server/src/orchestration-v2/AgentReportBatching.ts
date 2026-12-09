import {
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { modelSelectionsEqual } from "@t3tools/shared/model";

export const MAX_COALESCED_AGENT_REPORT_RUNS = 8;
export const MAX_COALESCED_AGENT_REPORT_BYTES = 32 * 1024;

export interface IncomingAgentReportBatchEntry {
  readonly run: OrchestrationV2Run;
  readonly message: OrchestrationV2ConversationMessage;
  readonly senderLabel: string;
}

export interface IncomingAgentReportBatchPlan {
  readonly headRun: OrchestrationV2Run;
  readonly headMessage: OrchestrationV2ConversationMessage;
  readonly absorbedRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly mergedText: string;
}

function isBatchableIncomingAgentReportRun(
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
): message is OrchestrationV2ConversationMessage {
  if (
    run.status !== "queued" ||
    run.queueHeld === true ||
    run.freshContext === true ||
    run.workspacePreparation !== undefined ||
    run.outputSchema !== undefined ||
    run.sourcePlanRef !== undefined ||
    run.delegatedTaskId !== undefined ||
    run.delegatedCompletion !== undefined
  ) {
    return false;
  }
  if (message === undefined || message.role !== "user") {
    return false;
  }
  if (
    message.createdBy !== "agent" ||
    message.senderThreadId === undefined ||
    message.attachments.length > 0 ||
    message.context !== undefined ||
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined ||
    message.scheduledTaskId !== undefined ||
    message.idleCompaction !== undefined
  ) {
    return false;
  }
  return !isSlashCommand({ text: message.text, attachments: message.attachments });
}

function formatCoalescedAgentReportText(
  entries: ReadonlyArray<{
    readonly senderLabel: string;
    readonly senderThreadId: ThreadId;
    readonly text: string;
  }>,
): string {
  const header = `[Batched incoming reports: ${entries.length} queued thread messages merged on dequeue]`;
  const sections = entries.map((entry, index) => {
    const label = entry.senderLabel.trim() || String(entry.senderThreadId);
    return `--- Report ${index + 1} (${label}) ---\n${entry.text.trim()}`;
  });
  return `${header}\n\n${sections.join("\n\n")}`;
}

export function planIncomingAgentReportBatch(input: {
  readonly orderedQueuedRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly headRunId: OrchestrationV2Run["id"];
  readonly messagesById: ReadonlyMap<
    OrchestrationV2ConversationMessage["id"],
    OrchestrationV2ConversationMessage
  >;
  readonly resolveModelSelection: (run: OrchestrationV2Run) => ModelSelection;
  readonly resolveSenderLabel: (message: OrchestrationV2ConversationMessage) => string;
  readonly maxRuns?: number;
  readonly maxBytes?: number;
}): IncomingAgentReportBatchPlan | null {
  const maxRuns = input.maxRuns ?? MAX_COALESCED_AGENT_REPORT_RUNS;
  const maxBytes = input.maxBytes ?? MAX_COALESCED_AGENT_REPORT_BYTES;
  const unheld = input.orderedQueuedRuns.filter((run) => run.queueHeld !== true);
  const headRun = unheld[0];
  if (headRun === undefined || headRun.id !== input.headRunId) {
    return null;
  }
  const headMessage = input.messagesById.get(headRun.userMessageId);
  if (!isBatchableIncomingAgentReportRun(headRun, headMessage)) {
    return null;
  }
  const headSelection = input.resolveModelSelection(headRun);
  const selected: Array<IncomingAgentReportBatchEntry> = [
    {
      run: headRun,
      message: headMessage,
      senderLabel: input.resolveSenderLabel(headMessage),
    },
  ];
  let mergedText = "";

  for (const candidate of unheld.slice(1)) {
    if (selected.length >= maxRuns) break;
    const candidateMessage = input.messagesById.get(candidate.userMessageId);
    if (!isBatchableIncomingAgentReportRun(candidate, candidateMessage)) {
      break;
    }
    if (!modelSelectionsEqual(headSelection, input.resolveModelSelection(candidate))) {
      break;
    }
    const nextEntry: IncomingAgentReportBatchEntry = {
      run: candidate,
      message: candidateMessage,
      senderLabel: input.resolveSenderLabel(candidateMessage),
    };
    const nextFormatted = formatCoalescedAgentReportText(
      [...selected, nextEntry].map((entry) => ({
        senderLabel: entry.senderLabel,
        senderThreadId: entry.message.senderThreadId!,
        text: entry.message.text,
      })),
    );
    if (Buffer.byteLength(nextFormatted, "utf8") > maxBytes) {
      break;
    }
    selected.push(nextEntry);
    mergedText = nextFormatted;
  }

  if (selected.length < 2) {
    return null;
  }

  return {
    headRun,
    headMessage,
    absorbedRuns: selected.slice(1).map((entry) => entry.run),
    mergedText,
  };
}
