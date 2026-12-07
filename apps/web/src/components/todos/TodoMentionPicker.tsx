import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ComposerThreadItem } from "@t3tools/client-runtime/composerThreadItems";
import { matchTodoMentionThreads } from "@t3tools/client-runtime/state/todoMention";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessageSquareIcon, XIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell, useVisibleThreadShells } from "~/state/entities";

import { TodoThreadChip } from "./TodoThreadChip";

/**
 * Threads the open `@query` can mention, found by the composer's thread search. Subscribes to the
 * shells only while a query is open.
 */
export function useTodoMentionCandidates(
  environmentId: EnvironmentId,
  query: string | null,
  mentionThreadIds: ReadonlyArray<ThreadId>,
  now: string,
): ReadonlyArray<ComposerThreadItem> {
  const shells = useVisibleThreadShells(query !== null);
  if (query === null) return [];
  return matchTodoMentionThreads({
    shells,
    environmentId,
    mentionThreadIds,
    query,
    now: Date.parse(now),
  });
}

/** The thread list under a to-do row. The row owns the keys; this only shows and picks. */
export function TodoMentionPicker(props: {
  readonly candidates: ReadonlyArray<ComposerThreadItem>;
  readonly activeIndex: number;
  readonly onPick: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  return (
    <div
      role="listbox"
      aria-label={gt`Mention a thread`}
      className="absolute top-full left-9 z-30 mt-1 max-h-64 w-72 max-w-[calc(100%-2rem)] overflow-y-auto rounded-md border bg-popover p-1 shadow-lg"
    >
      {props.candidates.length === 0 ? (
        <div role="status" className="px-2 py-3 text-sm text-muted-foreground">
          {gt`No matching threads`}
        </div>
      ) : (
        props.candidates.map((item, index) => (
          <button
            key={item.id}
            type="button"
            role="option"
            aria-selected={index === props.activeIndex}
            // Keeps focus in the to-do's input, so the pick does not blur and save the line.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => props.onPick(item.thread.threadId)}
            className={cn(
              "flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm",
              index === props.activeIndex ? "bg-accent" : "hover:bg-accent/60",
            )}
          >
            <MessageSquareIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{item.label}</span>
          </button>
        ))
      )}
    </div>
  );
}

/** A thread a line mentions: the live chip, or a fallback that can still be removed. */
export function TodoMentionChip(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly now: string;
  readonly disabled: boolean;
  readonly selected?: boolean | undefined;
  readonly onBeforeOpen?: (() => void) | undefined;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const live = shell !== null && shell.deletedAt === null ? shell : null;
  return (
    <span
      contentEditable={false}
      data-todo-mention-id={props.threadId}
      // Keeps focus in the active outline row so clicking a chip or its remove button never drops a draft.
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-sm align-middle",
        props.selected && "ring-1 ring-ring",
      )}
    >
      {live === null ? (
        <span className="rounded-sm bg-muted/70 px-1 py-0.5 text-2xs text-muted-foreground">
          {gt`Thread unavailable`}
        </span>
      ) : (
        <TodoThreadChip shell={live} now={props.now} onClick={props.onBeforeOpen} />
      )}
      <button
        type="button"
        tabIndex={-1}
        disabled={props.disabled}
        aria-label={gt`Remove thread mention`}
        onClick={(event) => {
          event.stopPropagation();
          props.onRemove();
        }}
        className="flex size-4 cursor-pointer items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
      >
        <XIcon className="size-3" aria-hidden />
      </button>
    </span>
  );
}
