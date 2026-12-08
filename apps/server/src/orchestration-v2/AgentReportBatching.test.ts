import {
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  MAX_COALESCED_AGENT_REPORT_BYTES,
  MAX_COALESCED_AGENT_REPORT_RUNS,
  planIncomingAgentReportBatch,
} from "./AgentReportBatching.ts";

const NOW = DateTime.makeUnsafe("2026-12-08T10:00:00.000Z");
const THREAD_ID = ThreadId.make("thread:bot-main");
const DEFAULT_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

function makeRun(index: number, overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run {
  return {
    id: RunId.make(`run:${index}`),
    threadId: THREAD_ID,
    ordinal: index,
    queuePosition: index,
    status: "queued",
    userMessageId: MessageId.make(`msg:${index}`),
    providerInstanceId: DEFAULT_MODEL.instanceId,
    modelSelection: DEFAULT_MODEL,
    rootNodeId: null,
    activeAttemptId: null,
    providerThreadId: null,
    contextHandoffId: null,
    requestedAt: NOW,
    startedAt: null,
    completedAt: null,
    ...overrides,
  } as OrchestrationV2Run;
}

function makeMessage(
  index: number,
  text: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(`msg:${index}`),
    threadId: THREAD_ID,
    role: "user",
    text,
    attachments: [],
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make(`thread:child-${index}`),
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as OrchestrationV2ConversationMessage;
}

function plan(
  runs: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  options?: { maxRuns?: number; maxBytes?: number },
) {
  const messagesById = new Map(messages.map((message) => [message.id, message]));
  return planIncomingAgentReportBatch({
    orderedQueuedRuns: runs,
    headRunId: runs[0]!.id,
    messagesById,
    resolveModelSelection: (run) => run.modelSelection,
    resolveSenderLabel: (message) => `Child ${message.senderThreadId}`,
    ...options,
  });
}

describe("planIncomingAgentReportBatch", () => {
  it("coalesces consecutive matching incoming agent reports at the head of the queue", () => {
    const runs = [makeRun(1), makeRun(2), makeRun(3)];
    const messages = [
      makeMessage(1, "Finished migration."),
      makeMessage(2, "Tests are green."),
      makeMessage(3, "Docs updated."),
    ];
    const batch = plan(runs, messages);
    expect(batch).not.toBeNull();
    expect(batch?.headRun.id).toBe(runs[0]!.id);
    expect(batch?.absorbedRuns.map((run) => run.id)).toEqual([runs[1]!.id, runs[2]!.id]);
    expect(batch?.mergedText).toContain("3 queued thread messages merged on dequeue");
    expect(batch?.mergedText).toContain("Finished migration.");
    expect(batch?.mergedText).toContain("Tests are green.");
    expect(batch?.mergedText).toContain("Docs updated.");
  });

  it("returns null when only one eligible incoming agent report is queued", () => {
    const runs = [makeRun(1)];
    const messages = [makeMessage(1, "Solo report.")];
    expect(plan(runs, messages)).toBeNull();
  });

  it("stops at the first non-agent, attachment-bearing, or config-mismatched run without reordering", () => {
    const runs = [makeRun(1), makeRun(2), makeRun(3), makeRun(4)];
    const withUserBarrier = plan(runs, [
      makeMessage(1, "First"),
      makeMessage(2, "Second"),
      makeMessage(3, "User follow-up", { createdBy: "user", senderThreadId: undefined }),
      makeMessage(4, "Fourth"),
    ]);
    expect(withUserBarrier?.absorbedRuns.map((run) => run.id)).toEqual([runs[1]!.id]);

    const withAttachmentBarrier = plan(runs, [
      makeMessage(1, "First"),
      makeMessage(2, "Has file", {
        attachments: [
          { type: "file", id: "f1", name: "a.txt", mimeType: "text/plain", sizeBytes: 5 },
        ],
      }),
      makeMessage(3, "Third"),
    ]);
    expect(withAttachmentBarrier).toBeNull();

    const withModelBarrier = plan(
      [
        makeRun(1),
        makeRun(2, {
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3" },
        }),
        makeRun(3),
      ],
      [makeMessage(1, "First"), makeMessage(2, "Second"), makeMessage(3, "Third")],
    );
    expect(withModelBarrier).toBeNull();
  });

  it("enforces the 8-run cap and 32KB byte cap", () => {
    const manyRuns = Array.from({ length: 12 }, (_, idx) => makeRun(idx + 1));
    const manyMessages = manyRuns.map((_, idx) => makeMessage(idx + 1, `Report #${idx + 1}`));
    const cappedByCount = plan(manyRuns, manyMessages);
    expect(cappedByCount?.absorbedRuns).toHaveLength(MAX_COALESCED_AGENT_REPORT_RUNS - 1);

    const largeChunk = "x".repeat(12_000);
    const largeRuns = [makeRun(1), makeRun(2), makeRun(3), makeRun(4)];
    const largeMessages = largeRuns.map((_, idx) => makeMessage(idx + 1, largeChunk));
    const cappedByBytes = plan(largeRuns, largeMessages);
    expect(cappedByBytes).not.toBeNull();
    expect(cappedByBytes?.absorbedRuns).toHaveLength(1);
    expect(Buffer.byteLength(cappedByBytes!.mergedText, "utf8")).toBeLessThanOrEqual(
      MAX_COALESCED_AGENT_REPORT_BYTES,
    );
  });
});
