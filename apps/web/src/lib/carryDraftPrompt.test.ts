import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import { carryDraftPrompt } from "./carryDraftPrompt";

const before = scopeThreadRef(EnvironmentId.make("env-macbook"), ThreadId.make("thread-before"));
const after = scopeThreadRef(EnvironmentId.make("env-mini"), ThreadId.make("thread-after"));
const prompt = (ref: typeof before) =>
  useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "";

describe("carryDraftPrompt", () => {
  beforeEach(() => {
    useComposerDraftStore.getState().setPrompt(before, "");
    useComposerDraftStore.getState().setPrompt(after, "");
  });

  it("moves unsent text to where the conversation continues", () => {
    useComposerDraftStore.getState().setPrompt(before, "half a thought");
    carryDraftPrompt(before, after);
    expect([prompt(before), prompt(after)]).toEqual(["", "half a thought"]);
  });

  it("leaves both alone when the thread it continues as has text of its own", () => {
    useComposerDraftStore.getState().setPrompt(before, "old text");
    useComposerDraftStore.getState().setPrompt(after, "new text");
    carryDraftPrompt(before, after);
    expect([prompt(before), prompt(after)]).toEqual(["old text", "new text"]);
  });
});
