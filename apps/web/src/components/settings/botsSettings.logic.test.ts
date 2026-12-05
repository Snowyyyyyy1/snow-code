import { type Bot, BotId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  botMemoryEntryFromDraft,
  botMemoryToDraft,
  botToDraft,
  botUpdateFromDraft,
  emptyBotMemoryDraft,
  modelChainDraftEntry,
} from "./botsSettings.logic";

const codex = (model: string) => ({ instanceId: ProviderInstanceId.make("codex"), model });

const bot: Bot = {
  id: BotId.make("00000000-0000-4000-8000-000000000001"),
  displayName: "Scout",
  avatar: { kind: "emoji", emoji: "🦉", color: "#6366f1" },
  persona: "Curious.",
  rules: "",
  modelChain: [codex("gpt-5.4")],
  primary: false,
  private: false,
  workStyle: "threads",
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
};

describe("botUpdateFromDraft", () => {
  it("is null when nothing changed", () => {
    expect(botUpdateFromDraft(bot, botToDraft(bot))).toBeNull();
  });

  it("sends only the changed fields, with a trimmed name", () => {
    const draft = botToDraft(bot);
    expect(
      botUpdateFromDraft(bot, {
        ...draft,
        displayName: "  Owl ",
        primary: true,
        private: true,
        workStyle: "here",
        modelChain: [...draft.modelChain, modelChainDraftEntry(codex("gpt-5.4-mini"))],
      }),
    ).toEqual({
      id: bot.id,
      displayName: "Owl",
      primary: true,
      private: true,
      workStyle: "here",
      modelChain: [codex("gpt-5.4"), codex("gpt-5.4-mini")],
    });
  });

  it("sends an emptied model chain, which means the global default", () => {
    expect(botUpdateFromDraft(bot, { ...botToDraft(bot), modelChain: [] })).toEqual({
      id: bot.id,
      modelChain: [],
    });
  });
});

describe("botMemoryEntryFromDraft", () => {
  const existing = [{ type: "user" as const, slug: "prefers-short-replies" }];

  it("gives a new entry a fresh slug from its name", () => {
    const entry = botMemoryEntryFromDraft(
      {
        ...emptyBotMemoryDraft(),
        name: "Prefers short replies",
        description: "Keep answers brief",
        body: "",
      },
      existing,
    );
    expect(entry).toMatchObject({ type: "user", slug: "prefers-short-replies-2" });
  });

  it("keeps an existing entry's slug, and moves it to a free slug when its type changes", () => {
    const draft = botMemoryToDraft({
      type: "user",
      slug: "prefers-short-replies",
      name: "Prefers short replies",
      description: "Keep answers brief",
      body: "Seen in many threads.",
    });
    expect(botMemoryEntryFromDraft(draft, existing)?.slug).toBe("prefers-short-replies");
    expect(botMemoryEntryFromDraft({ ...draft, type: "feedback" }, existing)).toMatchObject({
      type: "feedback",
      slug: "prefers-short-replies",
    });
  });

  it("rejects what the server would reject: a blank or multi-line name or description", () => {
    const draft = { ...emptyBotMemoryDraft(), name: "Name", description: "Line" };
    expect(botMemoryEntryFromDraft(draft, [])).not.toBeNull();
    expect(botMemoryEntryFromDraft({ ...draft, name: "  " }, [])).toBeNull();
    expect(botMemoryEntryFromDraft({ ...draft, description: "one\ntwo" }, [])).toBeNull();
    expect(botMemoryEntryFromDraft({ ...draft, body: "x".repeat(4_001) }, [])).toBeNull();
  });
});
