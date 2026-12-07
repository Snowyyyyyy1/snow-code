import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { PendingThreadMessage } from "@t3tools/client-runtime/platform";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { trimMessageText } from "@t3tools/shared/model";
import { Clock3Icon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { threadMessageOutbox } from "../../state/threadMessageOutbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const previewText = (entry: PendingThreadMessage) =>
  trimMessageText(
    composerFileLinksToPlainText(
      replaceComposerContextReferences(entry.text, (reference) => reference.label),
    ),
  );

/**
 * Messages this device holds for the thread until its environment is back. They look like queued
 * turns, since neither has reached the server, and say why they wait.
 */
export function ThreadOutboxMessages(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const entries = useAtomValue(threadMessageOutbox.environmentEntriesAtom(props.environmentId));
  const cancel = useAtomCommand(threadMessageOutbox.cancel);
  const waiting = entries.filter((entry) => entry.threadId === props.threadId);
  if (waiting.length === 0) return null;

  return (
    <section
      aria-label={gt`Messages waiting to send`}
      data-thread-outbox="true"
      className="relative mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-2 pb-4"
    >
      <ol className="flex flex-col items-end gap-3">
        {waiting.map((entry) => {
          const text = previewText(entry);
          return (
            <li key={entry.commandId} className="flex w-full flex-col items-end gap-1">
              {/* Dashed and unfilled, like a queued turn: the server has not seen it. */}
              <div
                className={cn(
                  "flex min-w-0 max-w-[80%] flex-col rounded-2xl border border-dashed px-3 py-2 text-sm text-muted-foreground",
                  entry.failure === undefined
                    ? "border-muted-foreground/40"
                    : "border-destructive/36",
                )}
              >
                <p className="whitespace-pre-wrap wrap-anywhere" dir={markdownProseDirection(text)}>
                  {text}
                </p>
              </div>
              <div className="flex items-center gap-0.5 pe-1 text-xs text-muted-foreground">
                {entry.failure === undefined ? (
                  <span className="flex items-center gap-1 px-1">
                    <Clock3Icon aria-hidden className="size-3" />
                    <T>Waiting to send</T>
                  </span>
                ) : (
                  <span className="px-1 text-destructive">
                    {entry.failure ? gt`Not sent: ${{ reason: entry.failure }}` : gt`Not sent`}
                  </span>
                )}
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Cancel sending this message`}
                      onClick={() => {
                        void cancel({ commandId: entry.commandId });
                      }}
                    />
                  }
                  label={<T>Cancel sending</T>}
                >
                  <XIcon />
                </SharedTooltipTrigger>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** Keeps the outbox loaded and draining while the app runs, whichever thread is on screen. */
export function ThreadMessageOutboxSync() {
  useAtomMount(threadMessageOutbox.syncAtom);
  return null;
}
