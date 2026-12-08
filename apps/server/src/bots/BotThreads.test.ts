import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  modelFallbackNotice,
  modelSelectionKey,
  modelUnavailableReason,
  pickFromChain,
  pickNextFromChain,
  runtimeModelFailoverNotice,
} from "./BotThreads.ts";

const selection = (instanceId: string, model: string) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model,
});

const provider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("claude"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-03T00:00:00.000Z",
  models: [{ slug: "claude-haiku-5-5", name: "Haiku", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...overrides,
});

describe("bot model chain", () => {
  it("takes the first entry nothing rules out and names the ones it passed over", () => {
    const fallback = selection("codex", "gpt-5.4");
    const unavailable = new Map([
      ["gone", "provider instance gone does not exist"],
      ["off", "provider instance off is disabled"],
    ]);
    const pick = pickFromChain(
      [
        selection("gone", "a"),
        selection("off", "b"),
        selection("claude", "c"),
        selection("x", "d"),
      ],
      fallback,
      (entry) => unavailable.get(entry.instanceId) ?? null,
    );
    assert.deepEqual(pick.selection, selection("claude", "c"));
    assert.deepEqual(
      pick.skipped.map((skip) => skip.selection.instanceId),
      ["gone", "off"],
    );
    assert.equal(
      modelFallbackNotice(pick),
      [
        "Skipped a (gone): provider instance gone does not exist.",
        "Skipped b (off): provider instance off is disabled.",
        "Using c (claude).",
      ].join("\n"),
    );
  });

  it("falls back when the chain is empty or every entry is out", () => {
    const fallback = selection("codex", "gpt-5.4");
    const empty = pickFromChain([], fallback, () => null);
    assert.deepEqual(empty, { selection: fallback, skipped: [] });
    assert.isNull(modelFallbackNotice(empty));

    const exhausted = pickFromChain([selection("gone", "a")], fallback, () => "down");
    assert.deepEqual(exhausted.selection, fallback);
    assert.equal(modelFallbackNotice(exhausted), "Skipped a (gone): down.\nUsing gpt-5.4 (codex).");
  });

  it("counts a provider as available only when it exists, is on, ready and offers the model", () => {
    const wanted = selection("claude", "claude-haiku-5-5");
    assert.isNull(modelUnavailableReason(wanted, provider(), true));
    assert.match(modelUnavailableReason(wanted, undefined, true) ?? "", /does not exist/);
    assert.match(
      modelUnavailableReason(wanted, provider({ enabled: false }), true) ?? "",
      /disabled/,
    );
    assert.match(modelUnavailableReason(wanted, provider(), false) ?? "", /off for this project/);
    assert.match(
      modelUnavailableReason(wanted, provider({ installed: false }), true) ?? "",
      /not installed/,
    );
    assert.equal(
      modelUnavailableReason(wanted, provider({ status: "error", message: "Signed out." }), true),
      "Signed out.",
    );
    assert.match(
      modelUnavailableReason(selection("claude", "retired"), provider(), true) ?? "",
      /does not offer this model/,
    );
    assert.isNull(
      modelUnavailableReason(selection("claude", "anything"), provider({ models: [] }), true),
    );
  });

  it("picks the next untried available entry in chain order without looping", () => {
    const first = selection("claude", "claude-opus-4-6");
    const second = selection("codex", "gpt-5.4");
    const third = selection("antigravity", "gemini-3-pro");
    const tried = new Set<string>([modelSelectionKey(first)]);

    const pick = pickNextFromChain([first, second, third], first, tried, (entry) =>
      entry.instanceId === second.instanceId ? "provider disabled" : null,
    );
    assert.isNotNull(pick);
    assert.deepEqual(pick!.selection, third);
    assert.deepEqual(
      pick!.skipped.map((item) => item.selection),
      [second],
    );
    assert.equal(
      runtimeModelFailoverNotice({
        from: first,
        to: third,
        reason: "rate limiting (429)",
        skipped: pick!.skipped,
      }),
      [
        "Switched from claude-opus-4-6 (claude) after rate limiting (429).",
        "Skipped gpt-5.4 (codex): provider disabled.",
        "Continuing with gemini-3-pro (antigravity).",
      ].join("\n"),
    );

    tried.add(modelSelectionKey(second));
    tried.add(modelSelectionKey(third));
    assert.isNull(pickNextFromChain([first, second, third], third, tried, () => null));
  });
});
