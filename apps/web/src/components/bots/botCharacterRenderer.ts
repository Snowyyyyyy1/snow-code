import type { BotCharacterRenderer } from "@t3tools/bot-character";
import { useSyncExternalStore } from "react";

type CharacterModule = typeof import("@t3tools/bot-character");

let loaded: CharacterModule | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  loading ??= import("@t3tools/bot-character").then(
    (module) => {
      loaded = module;
      for (const notify of listeners) notify();
    },
    () => {
      loading = null;
    },
  );
  return () => {
    listeners.delete(listener);
  };
}

const NOT_LOADED = () => undefined;

/**
 * The character renderer, loaded on first use so it stays out of the main chunk. Undefined while
 * it loads; null in builds without one.
 */
export function useBotCharacterRenderer(): BotCharacterRenderer | null | undefined {
  return useSyncExternalStore(subscribe, () => loaded?.characterRenderer, NOT_LOADED);
}
