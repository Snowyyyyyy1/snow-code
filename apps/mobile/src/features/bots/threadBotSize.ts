import { AsyncResult, Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";

import { mobilePreferencesAtom } from "../../state/preferences";

// Fits the 44pt working row without growing it.
export const DEFAULT_THREAD_BOT_SIZE = 40;

const threadBotSizeAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return (
    (AsyncResult.isSuccess(preferences) ? preferences.value.threadBotSize : undefined) ??
    DEFAULT_THREAD_BOT_SIZE
  );
}).pipe(Atom.withLabel("mobile:bots:thread-bot-size"));

/** Points a thread's bot stands at on this device, on the composer and in its working row. */
export function useThreadBotSize(): number {
  return useAtomValue(threadBotSizeAtom);
}
