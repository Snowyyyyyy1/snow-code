import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type BotActivityThread,
  botActivity,
  botActivityBeat,
  botLiveItemActivity,
  botThreadActivity,
} from "./botActivity.ts";
import type { ThreadRunSummary, ThreadRuntimeSummary } from "./state/models.ts";

const runtime = (status: ThreadRuntimeSummary["status"]): ThreadRuntimeSummary => ({
  status,
  activeRunId: status === "idle" ? null : RunId.make("run-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  updatedAt: "2026-12-01T00:00:00.000Z",
});

const latestRun = (status: ThreadRunSummary["status"]): ThreadRunSummary => ({
  runId: RunId.make("run-1"),
  status,
  requestedAt: null,
  startedAt: null,
  completedAt: null,
  assistantMessageId: null,
});

const thread = (
  overrides: Partial<BotActivityThread & { updatedAt: string; archivedAt: string | null }> = {},
) => ({
  runtime: runtime("idle"),
  latestRun: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  updatedAt: "2026-12-01T00:00:00.000Z",
  archivedAt: null,
  ...overrides,
});

describe("botLiveItemActivity", () => {
  it("names the bot tool that is running, whatever prefix the provider adds", () => {
    for (const toolName of ["recall", "mcp__t3-code__recall", "t3-code.recall", "t3-code/recall"]) {
      expect(botLiveItemActivity([{ type: "dynamic_tool", status: "running", toolName }])).toBe(
        "recalling",
      );
    }
    expect(
      botLiveItemActivity([
        { type: "dynamic_tool", status: "running", toolName: "mcp__t3-code__memory_write" },
      ]),
    ).toBe("remembering");
    expect(
      botLiveItemActivity([{ type: "dynamic_tool", status: "running", toolName: "bot_handoff" }]),
    ).toBe("handingOff");
  });

  it("reads the newest running item and skips finished ones", () => {
    expect(
      botLiveItemActivity([
        { type: "web_search", status: "running" },
        { type: "dynamic_tool", status: "completed", toolName: "bot_consult" },
      ]),
    ).toBe("searching");
    expect(
      botLiveItemActivity([{ type: "dynamic_tool", status: "running", toolName: "deploy" }]),
    ).toBe("working");
    expect(botLiveItemActivity([{ type: "command_execution", status: "completed" }])).toBeNull();
  });
});

describe("botThreadActivity", () => {
  it("puts a question to the user ahead of the work", () => {
    expect(
      botThreadActivity(thread({ runtime: runtime("running"), hasPendingApprovals: true })),
    ).toBe("needsApproval");
    expect(
      botThreadActivity(thread({ runtime: runtime("running"), hasPendingUserInput: true })),
    ).toBe("needsAnswer");
  });

  it("thinks while a run is open, unless the live item says more", () => {
    expect(botThreadActivity(thread({ runtime: runtime("starting") }))).toBe("thinking");
    expect(botThreadActivity(thread({ runtime: runtime("running") }), "recalling")).toBe(
      "recalling",
    );
  });

  it("ignores a stale live item once the run has ended", () => {
    expect(botThreadActivity(thread(), "recalling")).toBe("idle");
    expect(botThreadActivity(thread({ latestRun: latestRun("failed") }))).toBe("failed");
  });
});

describe("botActivity", () => {
  it("shows a waiting question from any thread before work in another", () => {
    expect(
      botActivity([
        thread({ runtime: runtime("running"), updatedAt: "2026-12-02T00:00:00.000Z" }),
        thread({ hasPendingApprovals: true }),
      ]),
    ).toBe("needsApproval");
  });

  it("shows a failure only while it is the newest thread", () => {
    const failed = thread({ latestRun: latestRun("failed") });
    expect(botActivity([failed])).toBe("failed");
    expect(
      botActivity([
        failed,
        thread({ latestRun: latestRun("completed"), updatedAt: "2026-12-02T00:00:00.000Z" }),
      ]),
    ).toBe("idle");
  });

  it("leaves archived threads out", () => {
    expect(
      botActivity([
        thread({ runtime: runtime("running"), archivedAt: "2026-12-02T00:00:00.000Z" }),
      ]),
    ).toBe("idle");
  });
});

describe("botActivityBeat", () => {
  it("arrives when work starts and finishes when it ends without a failure", () => {
    expect(botActivityBeat("idle", "thinking")).toBe("arrived");
    expect(botActivityBeat("failed", "recalling")).toBe("arrived");
    expect(botActivityBeat("working", "idle")).toBe("finished");
    expect(botActivityBeat("working", "failed")).toBeNull();
    expect(botActivityBeat("thinking", "recalling")).toBeNull();
    expect(botActivityBeat("idle", "idle")).toBeNull();
  });
});
