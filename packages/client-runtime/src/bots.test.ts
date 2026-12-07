import {
  type Bot,
  botDispatchedTag,
  botGroupThreadTag,
  BotGroupId,
  BotId,
  botThreadTag,
  type ModelSelection,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  botCreateFromDraft,
  botGroupMemberChoices,
  botGroupMemberNames,
  botGroupMembersValid,
  botDraftsEqual,
  botLabel,
  botMemoryEntryFromDraft,
  botMemoryToDraft,
  botSwitchBlockedByWork,
  botToDraft,
  botUpdateFromDraft,
  DEFAULT_BOT_AVATAR,
  emptyBotDraft,
  emptyBotMemoryDraft,
  modelChainDraftEntry,
  moveModelChainEntry,
  newBotMemorySlug,
  sortBots,
  threadBot,
  threadFollowUpBehavior,
  toggleBotGroupMember,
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

  it("returns null for an untagged, dispatched-only, or deleted bot thread", () => {
    expect(threadBot([ALPHA], ["pinned"])).toBeNull();
    expect(threadBot([ALPHA], [botDispatchedTag(ALPHA.id)])).toBeNull();
    expect(threadBot([ALPHA], [botThreadTag(GAMMA.id)])).toBeNull();
    expect(threadBot(null, [botThreadTag(ALPHA.id)])).toBeNull();
  });
});

describe("threadFollowUpBehavior", () => {
  const defaults = { project: "steer", bot: "queue" } as const;
  const GROUP = BotGroupId.make("00000000-0000-4000-8000-0000000000aa");

  it("queues in a bot's thread and in a group chat by default", () => {
    expect(threadFollowUpBehavior([botThreadTag(ALPHA.id)], defaults)).toBe("queue");
    expect(threadFollowUpBehavior([botGroupThreadTag(GROUP)], defaults)).toBe("queue");
  });

  it("gives project threads, including ones a bot dispatched, the project setting", () => {
    expect(threadFollowUpBehavior(undefined, defaults)).toBe("steer");
    expect(threadFollowUpBehavior(["pinned"], defaults)).toBe("steer");
    expect(threadFollowUpBehavior([botDispatchedTag(ALPHA.id)], defaults)).toBe("steer");
  });

  it("reads each setting apart from the other", () => {
    const flipped = { project: "queue", bot: "steer" } as const;
    expect(threadFollowUpBehavior([botThreadTag(ALPHA.id)], flipped)).toBe("steer");
    expect(threadFollowUpBehavior(["pinned"], flipped)).toBe("queue");
  });
});

describe("bot group members", () => {
  const SECRET = { ...bot("00000000-0000-4000-8000-000000000004", "Secret"), private: true };

  it("offers bots that are not private, and keeps a member that became private", () => {
    const names = (members: ReadonlyArray<Bot["id"]>) =>
      botGroupMemberChoices([GAMMA, SECRET, ALPHA, BETA], members).map(
        (entry) => entry.displayName,
      );
    expect(names([])).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(names([SECRET.id])).toEqual(["Beta", "Alpha", "Gamma", "Secret"]);
  });

  it("adds members in speaking order and checks the group size", () => {
    const added = toggleBotGroupMember(toggleBotGroupMember([], GAMMA.id, true), ALPHA.id, true);
    expect(added).toEqual([GAMMA.id, ALPHA.id]);
    expect(botGroupMembersValid(added)).toBe(true);
    expect(toggleBotGroupMember(added, GAMMA.id, false)).toEqual([ALPHA.id]);
    expect(botGroupMembersValid([ALPHA.id])).toBe(false);
    expect(
      botGroupMemberNames({ members: [GAMMA.id, SECRET.id, ALPHA.id] }, [ALPHA, GAMMA]),
    ).toEqual(["Gamma", "Alpha"]);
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

describe("botSwitchBlockedByWork", () => {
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

  it("blocks while a run or background work is going", () => {
    expect(
      botSwitchBlockedByWork({ runtime: runtime("running"), pendingBackgroundTasks: [] }),
    ).toBe(true);
    expect(
      botSwitchBlockedByWork({
        runtime: runtime("idle"),
        pendingBackgroundTasks: [backgroundTask],
      }),
    ).toBe(true);
  });

  it("allows an idle thread", () => {
    expect(botSwitchBlockedByWork({ runtime: runtime("idle"), pendingBackgroundTasks: [] })).toBe(
      false,
    );
    expect(botSwitchBlockedByWork({ runtime: null, pendingBackgroundTasks: [] })).toBe(false);
  });
});

const codex = (model: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model,
});
const SCOUT: Bot = {
  ...bot("00000000-0000-4000-8000-000000000004", "Scout"),
  avatar: { kind: "emoji", emoji: "🦉", color: "#6366f1" },
  persona: "Curious.",
  modelChain: [codex("gpt-5.4")],
};

describe("botUpdateFromDraft", () => {
  it("is null when nothing changed", () => {
    expect(botUpdateFromDraft(SCOUT, botToDraft(SCOUT))).toBeNull();
  });

  it("sends only the changed fields, with a trimmed name", () => {
    const draft = botToDraft(SCOUT);
    expect(
      botUpdateFromDraft(SCOUT, {
        ...draft,
        displayName: "  Owl ",
        primary: true,
        private: true,
        modelChain: [...draft.modelChain, modelChainDraftEntry(codex("gpt-5.4-mini"))],
      }),
    ).toEqual({
      id: SCOUT.id,
      displayName: "Owl",
      primary: true,
      private: true,
      modelChain: [codex("gpt-5.4"), codex("gpt-5.4-mini")],
    });
  });

  it("sends an emptied model chain, which means the global default", () => {
    expect(botUpdateFromDraft(SCOUT, { ...botToDraft(SCOUT), modelChain: [] })).toEqual({
      id: SCOUT.id,
      modelChain: [],
    });
  });
});

describe("botCreateFromDraft", () => {
  it("needs a name", () => {
    expect(botCreateFromDraft(emptyBotDraft())).toBeNull();
    expect(botCreateFromDraft({ ...emptyBotDraft(), displayName: "   " })).toBeNull();
  });

  it("sends every field of the draft, with a trimmed name and the chain's selections", () => {
    expect(
      botCreateFromDraft({
        ...emptyBotDraft(),
        displayName: " Scout ",
        persona: "Curious.",
        modelChain: [modelChainDraftEntry(codex("gpt-5.4"))],
      }),
    ).toEqual({
      displayName: "Scout",
      avatar: DEFAULT_BOT_AVATAR,
      persona: "Curious.",
      rules: "",
      primary: false,
      private: false,
      modelChain: [codex("gpt-5.4")],
    });
  });
});

describe("botDraftsEqual", () => {
  it("ignores the row ids of model chain entries", () => {
    expect(botDraftsEqual(botToDraft(SCOUT), botToDraft(SCOUT))).toBe(true);
  });

  it("sees a moved chain entry", () => {
    const draft = {
      ...botToDraft(SCOUT),
      modelChain: [codex("a"), codex("b")].map(modelChainDraftEntry),
    };
    expect(
      botDraftsEqual(draft, { ...draft, modelChain: moveModelChainEntry(draft.modelChain, 0, 1) }),
    ).toBe(false);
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

describe("botLabel", () => {
  it("puts an emoji avatar before the name, and shows an image avatar's bot by name", () => {
    expect(botLabel(SCOUT)).toBe("🦉 Scout");
    expect(botLabel({ ...SCOUT, avatar: { kind: "image", assetId: "asset" } })).toBe("Scout");
  });
});
