import type { ScopedThreadRef } from "@t3tools/contracts";

import { useComposerDraftStore } from "../composerDraftStore";

/**
 * Moves unsent text from a thread to the thread its conversation continues as, when that one
 * has none of its own. Only the text moves: attachments and terminal contexts belong to the
 * computer the first thread ran on.
 */
export function carryDraftPrompt(from: ScopedThreadRef, to: ScopedThreadRef): void {
  const store = useComposerDraftStore.getState();
  const prompt = store.getComposerDraft(from)?.prompt ?? "";
  if (prompt.trim() === "" || (store.getComposerDraft(to)?.prompt ?? "").trim() !== "") return;
  store.setPrompt(to, prompt);
  store.setPrompt(from, "");
}
