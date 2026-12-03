import {
  type Bot,
  BotId,
  botThreadTag,
  type ModelSelection,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  botSwitchWaitsForNextTurn,
  moveModelChainEntry,
  newBotMemorySlug,
  sortBots,
  threadBot,
} from "./bots.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

const bot = (id: string, displayName: string, primary = false): Bot => ({
  id: BotId.make(id),
  displayName,
  avatar: { kind: "emoji", emoji: "🤖", color: "#336699" },
  persona: "",
  rules: "",
  modelChain: [],
  primary,
  private: false,
  mainThreadId: null,
  capabilities: {
    skills: "inherit",
    mcp: "inherit",
    tools: "inherit",
    skillAllow: [],
    mcpAllow: [],
    toolAllow: [],
  },
  toolPermissions: {},
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
});

const ALPHA = bot("00000000-0000-4000-8000-000000000001", "Alpha");
const BETA = bot("00000000-0000-4000-8000-000000000002", "Beta", true);
const GAMMA = bot("00000000-0000-4000-8000-000000000003", "Gamma");

describe("sortBots", () => {
  it("puts the primary bot first, then sorts by name", () => {
    expect(sortBots([GAMMA, ALPHA, BETA]).map((entry) => entry.displayName)).toEqual([
      "Beta",
      "Alpha",
      "Gamma",
    ]);
  });
});

describe("threadBot", () => {
  it("finds the bot the thread's tag names", () => {
    expect(threadBot([ALPHA, BETA], ["pinned", botThreadTag(BETA.id)])).toBe(BETA);
  });

  it("returns null for an untagged thread or a deleted bot", () => {
    expect(threadBot([ALPHA], ["pinned"])).toBeNull();
    expect(threadBot([ALPHA], [botThreadTag(GAMMA.id)])).toBeNull();
    expect(threadBot(null, [botThreadTag(ALPHA.id)])).toBeNull();
  });
});

describe("moveModelChainEntry", () => {
  const selection = (model: string): ModelSelection => ({
    instanceId: ProviderInstanceId.make("codex"),
    model,
  });
  const chain = [selection("a"), selection("b"), selection("c")];

  it("swaps an entry with its neighbor", () => {
    expect(moveModelChainEntry(chain, 1, -1).map((entry) => entry.model)).toEqual(["b", "a", "c"]);
    expect(moveModelChainEntry(chain, 1, 1).map((entry) => entry.model)).toEqual(["a", "c", "b"]);
  });

  it("leaves the chain alone when the move would leave its ends", () => {
    expect(moveModelChainEntry(chain, 0, -1)).toBe(chain);
    expect(moveModelChainEntry(chain, 2, 1)).toBe(chain);
  });
});

describe("newBotMemorySlug", () => {
  it("derives a file-safe slug from the name", () => {
    expect(newBotMemorySlug("Prefers pnpm, not npm!", "feedback", [])).toBe("prefers-pnpm-not-npm");
  });

  it("falls back to `entry` for a name without ASCII letters", () => {
    expect(newBotMemorySlug("喜欢简短回复", "user", [])).toBe("entry");
  });

  it("adds a suffix only when the same type already has the slug", () => {
    const existing = [
      { type: "user" as const, slug: "entry" },
      { type: "user" as const, slug: "entry-2" },
    ];
    expect(newBotMemorySlug("说明", "user", existing)).toBe("entry-3");
    expect(newBotMemorySlug("说明", "project", existing)).toBe("entry");
  });

  it("produces a slug the contract accepts for a long name", () => {
    const slug = newBotMemorySlug("x".repeat(200), "user", []);
    expect(slug).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
  });
});

describe("botSwitchWaitsForNextTurn", () => {
  const runtime = (status: "idle" | "running"): EnvironmentThreadShell["runtime"] => ({
    status,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("claude"),
    providerName: null,
    lastError: null,
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const backgroundTask: EnvironmentThreadShell["pendingBackgroundTasks"][number] = {
    kind: "command",
    taskId: "task-1",
  };

  it("waits while a run or background work is going", () => {
    expect(
      botSwitchWaitsForNextTurn({ runtime: runtime("running"), pendingBackgroundTasks: [] }),
    ).toBe(true);
    expect(
      botSwitchWaitsForNextTurn({
        runtime: runtime("idle"),
        pendingBackgroundTasks: [backgroundTask],
      }),
    ).toBe(true);
  });

  it("applies at once to an idle thread", () => {
    expect(
      botSwitchWaitsForNextTurn({ runtime: runtime("idle"), pendingBackgroundTasks: [] }),
    ).toBe(false);
    expect(botSwitchWaitsForNextTurn({ runtime: null, pendingBackgroundTasks: [] })).toBe(false);
  });
});
