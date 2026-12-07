import { BotId, type Bot, type BotMemoryEntry } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  botCapabilitiesCustomCount,
  botPromptFootprint,
  describeBotSchedule,
  estimateTokenCount,
  filterBotMemories,
  formatByteSize,
  groupBotMemories,
  parseAllowlistItems,
  renderBotMemoryIndex,
} from "./botInspector.logic";

const SAMPLE_MEMORIES: ReadonlyArray<BotMemoryEntry> = [
  {
    type: "user",
    slug: "name-rule",
    name: "Always call Snowyy",
    description: "Preferred display name",
    body: "Never use other names.",
    pinned: true,
  },
  {
    type: "project",
    slug: "t3code-branch",
    name: "Snow Code repo",
    description: "Uses snow-fast-check before pushing",
    body: "Run node scripts/snow-fast-check.ts",
  },
];

describe("botInspector.logic", () => {
  it("filters memories across title, description, body, and type with multi-word search", () => {
    expect(filterBotMemories(SAMPLE_MEMORIES, "")).toHaveLength(2);
    expect(filterBotMemories(SAMPLE_MEMORIES, "snowyy")).toHaveLength(1);
    expect(filterBotMemories(SAMPLE_MEMORIES, "project fast-check")).toHaveLength(1);
    expect(filterBotMemories(SAMPLE_MEMORIES, "nonexistent")).toHaveLength(0);
  });

  it("groups memories into pinned and searchable tiers", () => {
    const grouped = groupBotMemories(SAMPLE_MEMORIES);
    expect(grouped.pinned.map((entry) => entry.slug)).toEqual(["name-rule"]);
    expect(grouped.searchable.map((entry) => entry.slug)).toEqual(["t3code-branch"]);
  });

  it("parses and deduplicates allowlist entries", () => {
    expect(parseAllowlistItems("github, linear\ngithub,  ")).toEqual(["github", "linear"]);
  });

  it("counts custom capability allowlists and tool permission rules", () => {
    const bot: Bot = {
      id: BotId.make("00000000-0000-4000-8000-000000000042"),
      displayName: "Lumi",
      avatar: { kind: "emoji", emoji: "🔵", color: "#3b82f6" },
      persona: "",
      rules: "",
      modelChain: [],
      primary: true,
      private: false,
      mainThreadId: null,
      capabilities: {
        skills: "allowlist",
        mcp: "inherit",
        tools: "inherit",
        skillAllow: ["simplify"],
        mcpAllow: [],
        toolAllow: [],
      },
      toolPermissions: { Bash: "ask", Write: "deny" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(botCapabilitiesCustomCount(bot)).toBe(3);
  });

  it("formats schedule summaries concisely", () => {
    expect(describeBotSchedule({ type: "cron", expression: "0 9 * * 1-5" })).toBe("0 9 * * 1-5");
    expect(describeBotSchedule({ type: "interval", everyMs: 1_800_000 })).toBe("Every 30m");
    expect(describeBotSchedule({ type: "fixed_time", timeOfDay: "08:00" })).toBe("Daily at 08:00");
    expect(describeBotSchedule({ type: "webhook", signature: null })).toBe("Webhook");
  });

  it("estimates prompt footprint for identity text and MEMORY.md index", () => {
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(2048)).toBe("2.0 KB");
    expect(estimateTokenCount("")).toBe(0);
    expect(estimateTokenCount("hello world")).toBe(3);
    expect(estimateTokenCount("中文")).toBe(2);

    const index = renderBotMemoryIndex(SAMPLE_MEMORIES);
    expect(index).toContain("- [user/name-rule] Always call Snowyy: Preferred display name\n");
    const footprint = botPromptFootprint(
      { persona: "Concise helper", rules: "永远叫 Snowyy" },
      SAMPLE_MEMORIES,
    );
    expect(footprint.identityBytes).toBeGreaterThan(0);
    expect(footprint.identityTokens).toBeGreaterThan(0);
    expect(footprint.memoryIndexBytes).toBe(new TextEncoder().encode(index).byteLength);
    expect(footprint.memoryIndexTokens).toBeGreaterThan(0);
  });
});
