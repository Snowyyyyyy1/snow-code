import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef } from "react";

import { useThreadBot } from "../../state/bots";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";

const PREWARM_DEBOUNCE_MS = 250;
const PREWARM_COOLDOWN_MS = 30_000;

export function useTypingPrewarm(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly isServerThread: boolean;
  readonly isTurnRunning: boolean;
}): {
  readonly notifyTyping: (nextPrompt: string, textChanged: boolean) => void;
} {
  const { environmentId, threadId, isServerThread, isTurnRunning } = input;
  const prewarm = useAtomCommand(orchestrationEnvironment.prewarmThread);
  const canPrewarm = useAtomValue(
    orchestrationEnvironment.prewarmThread.permissionAtom(environmentId),
  );
  const threadRef =
    isServerThread && threadId !== null ? scopeThreadRef(environmentId, threadId) : null;
  const activeBot = useThreadBot(threadRef);
  const isBotMainThread =
    isServerThread &&
    threadId !== null &&
    activeBot !== null &&
    activeBot.mainThreadId === threadId;

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPrewarmAtByThreadRef = useRef<Map<string, number>>(new Map());
  const wasNonEmptyRef = useRef(false);

  const clearTimer = useEffectEvent(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  });

  const schedulePrewarm = useEffectEvent((targetThreadId: ThreadId) => {
    if (!canPrewarm || !isServerThread || isTurnRunning) return;
    const cacheKey = `${environmentId}:${targetThreadId}`;
    const now = Date.now();
    const lastSentAt = lastPrewarmAtByThreadRef.current.get(cacheKey);
    if (lastSentAt !== undefined && now - lastSentAt < PREWARM_COOLDOWN_MS) return;
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      lastPrewarmAtByThreadRef.current.set(cacheKey, Date.now());
      void prewarm({ environmentId, input: { threadId: targetThreadId } }).catch(() => {});
    }, PREWARM_DEBOUNCE_MS);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the prewarm debounce timer and typing-edge tracking for the mounted thread target
  useEffect(() => {
    wasNonEmptyRef.current = false;
    clearTimer();
    if (isBotMainThread && threadId !== null) {
      schedulePrewarm(threadId);
    }
    return clearTimer;
  }, [isBotMainThread, threadId]);

  const notifyTyping = (nextPrompt: string, textChanged: boolean) => {
    if (!textChanged || !isServerThread || threadId === null) return;
    const hasText = nextPrompt.trim().length > 0;
    const startedTyping = hasText && !wasNonEmptyRef.current;
    wasNonEmptyRef.current = hasText;
    if (startedTyping) {
      schedulePrewarm(threadId);
    }
  };

  return { notifyTyping };
}
