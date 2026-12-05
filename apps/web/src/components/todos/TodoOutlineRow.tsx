import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT } from "gt-react";
import {
  BellIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GripVerticalIcon,
  Maximize2Icon,
  MessageSquarePlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

import { cn, isMacPlatform } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { useQuietThreadShell } from "~/state/entities";
import { todoEnvironment } from "~/state/todos";

import { TodoMentionChip, TodoMentionPicker, useTodoMentionCandidates } from "./TodoMentionPicker";
import { TodoSchedulePopover, type TodoSchedulePatch } from "./TodoSchedulePopover";
import { TodoThreadChip } from "./TodoThreadChip";

import {
  resolveOutlineKey,
  type OutlineCommand,
  type OutlineRow,
  type OutlineViewAction,
} from "@t3tools/client-runtime/state/todoOutline";
import { parsePastedLines, type PastedLine } from "@t3tools/client-runtime/state/todoOutlineEdit";
import {
  findTodoMentionQuery,
  removeTodoMentionQuery,
  type TodoMentionQuery,
} from "@t3tools/client-runtime/state/todoMention";
import type { ThreadId } from "@t3tools/contracts";

export interface TodoFocusRequest {
  readonly key: string;
  /** A number puts the caret after that many characters. */
  readonly caret: "start" | "end" | number;
}

export interface TodoRowKeyInput {
  readonly text: string;
  readonly caret: number;
}

function formatRemindAt(remindAt: string, today: string): string {
  const date = new Date(remindAt);
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
    date,
  );
  const year = String(date.getFullYear()).padStart(4, "0");
  const localDay = `${year}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  if (localDay === today) return time;
  const dayLabel = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(year === today.slice(0, 4) ? {} : { year: "numeric" }),
  }).format(date);
  return `${dayLabel} ${time}`;
}

export function formatDay(day: string, today: string): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(day.slice(0, 4) === today.slice(0, 4) ? {} : { year: "numeric" }),
  }).format(new Date(`${day}T12:00:00`));
}

export function TodoOutlineRow(props: {
  readonly row: OutlineRow;
  readonly today: string;
  readonly now: string;
  readonly projectLabel: string | null;
  readonly environmentLabel: string | null;
  readonly focus: TodoFocusRequest | null;
  readonly autoFocus: boolean;
  readonly selected: boolean;
  readonly onCommand: (
    command: OutlineCommand | OutlineViewAction,
    key: string,
    input: TodoRowKeyInput,
  ) => void;
  /** The picked thread joins the line's mentions; the text loses its `@query`, with the caret where the `@` was. */
  readonly onMentionPick: (
    row: OutlineRow,
    next: { readonly text: string; readonly caret: number },
    threadId: ThreadId,
  ) => void;
  readonly onMentionRemove: (row: OutlineRow, threadId: ThreadId) => void;
  readonly onPaste: (
    row: OutlineRow,
    input: TodoRowKeyInput,
    lines: ReadonlyArray<PastedLine>,
  ) => void;
  readonly onHistory: (mode: "undo" | "redo") => void;
  readonly onZoom: (row: OutlineRow) => void;
  /** Shift-click extends the block selection to this row. */
  readonly onSelectTo: (row: OutlineRow) => void;
  readonly onTextCommit: (row: OutlineRow, text: string) => void;
  readonly onToggleComplete: (row: OutlineRow) => void;
  readonly onToggleCollapsed: (key: string, collapsed: boolean) => void;
  readonly onFocusHandled: (key: string) => void;
  readonly onConvert: (row: OutlineRow) => void;
  readonly onSchedule: (row: OutlineRow, patch: TodoSchedulePatch) => void;
}) {
  const { row } = props;
  const gt = useGT();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const skipBlurSave = useRef(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [mention, setMention] = useState<TodoMentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const canEdit = useAtomValue(todoEnvironment.upsert.permissionAtom(row.environmentId));
  const completed = row.todo.completedAt !== null;
  const threadShell = useQuietThreadShell(
    row.todo.threadId === null ? null : scopeThreadRef(row.environmentId, row.todo.threadId),
  );
  // A draft never sent, or a deleted thread, leaves no shell; converting again relinks.
  const linkedThread = threadShell !== null && threadShell.deletedAt === null ? threadShell : null;
  const value = draft ?? row.todo.text;
  const mentionCandidates = useTodoMentionCandidates(
    row.environmentId,
    mention?.query ?? null,
    row.todo.mentionThreadIds,
    props.now,
  );
  const activeMention = Math.min(mentionIndex, Math.max(mentionCandidates.length - 1, 0));
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: row.key, disabled: !canEdit });

  const focus = props.focus?.key === row.key ? props.focus : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the row input's DOM focus and caret in step with an explicit focus request.
  useLayoutEffect(() => {
    if (focus === null) return;
    const input = inputRef.current;
    if (input === null) return;
    input.focus();
    const caret =
      focus.caret === "start"
        ? 0
        : focus.caret === "end"
          ? input.value.length
          : Math.min(focus.caret, input.value.length);
    input.setSelectionRange(caret, caret);
    props.onFocusHandled(row.key);
  }, [focus, props, row.key]);

  const saveDraft = () => {
    if (draft !== null && draft !== row.todo.text) props.onTextCommit(row, draft);
    setDraft(null);
  };

  const pickMention = (threadId: ThreadId) => {
    if (mention === null) return;
    const next = removeTodoMentionQuery(inputRef.current?.value ?? value, mention);
    setDraft(null);
    setMention(null);
    props.onMentionPick(row, next, threadId);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const mac = isMacPlatform(navigator.platform);
    const mod = mac ? event.metaKey : event.ctrlKey;
    const letter = event.key.toLowerCase();
    if (mention !== null) {
      // While the thread list is open, its keys win over the outline's keys.
      const picked = mentionCandidates[activeMention];
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMention(null);
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (mentionCandidates.length > 0) {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          const count = mentionCandidates.length;
          setMentionIndex((activeMention + step + count) % count);
        }
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && picked !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        pickMention(picked.thread.threadId);
        return;
      }
    }
    if (mod && !event.altKey && (letter === "z" || (letter === "y" && !mac))) {
      event.preventDefault();
      // Unsaved typing is undone first, as one step; after that the outline's history runs.
      if (draft !== null && draft !== row.todo.text && letter === "z" && !event.shiftKey) {
        setDraft(row.todo.text);
        return;
      }
      saveDraft();
      props.onHistory(letter === "y" || event.shiftKey ? "redo" : "undo");
      return;
    }
    const caretAtStart = input.selectionStart === 0 && input.selectionEnd === 0;
    const caretAtEnd =
      input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
    const command = resolveOutlineKey({
      key: event.key,
      mod,
      shift: event.shiftKey,
      alt: event.altKey,
      caretAtStart,
      caretAtEnd,
      empty: input.value === "",
    });
    if (command === null) return;
    event.preventDefault();
    event.stopPropagation();
    skipBlurSave.current = true;
    props.onCommand(command, row.key, {
      text: input.value,
      caret: input.selectionStart ?? input.value.length,
    });
  };

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      aria-selected={props.selected}
      data-todo-row-key={row.key}
      className={cn(
        "group relative flex min-h-9 items-center gap-1 rounded-md px-1.5 py-0.5 outline-none hover:bg-accent/45 focus-within:bg-accent/55",
        props.selected && "bg-primary/12 hover:bg-primary/16",
        isDragging && "z-20 bg-background shadow-lg ring-1 ring-border",
      )}
      onMouseDown={(event) => {
        if (!event.shiftKey) return;
        event.preventDefault();
        props.onSelectTo(row);
      }}
    >
      {Array.from({ length: row.depth }, (_, level) => (
        <span
          key={level}
          aria-hidden
          className="pointer-events-none absolute inset-y-0 w-px bg-border/70"
          style={{ left: `calc(${level * 1.35}rem + 2.625rem)` }}
        />
      ))}
      <div
        className="flex min-w-0 flex-1 items-center"
        style={{ paddingLeft: `${row.depth * 1.35}rem` }}
      >
        <span
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={gt`Drag to-do`}
          className="-ml-0.5 flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/0 transition-colors hover:text-muted-foreground focus-visible:text-muted-foreground active:cursor-grabbing group-hover:text-muted-foreground/70"
        >
          <GripVerticalIcon className="size-3.5" />
        </span>
        {row.visibleChildCount > 0 ? (
          <button
            type="button"
            aria-label={row.collapsed ? gt`Expand children` : gt`Collapse children`}
            className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => props.onToggleCollapsed(row.key, !row.collapsed)}
          >
            {row.collapsed ? (
              <ChevronRightIcon className="size-3.5" />
            ) : (
              <ChevronDownIcon className="size-3.5" />
            )}
          </button>
        ) : (
          <span className="size-6 shrink-0" />
        )}
        {row.todo.isTodo ? (
          <Checkbox
            checked={completed}
            onCheckedChange={() => props.onToggleComplete(row)}
            disabled={!canEdit}
            aria-label={completed ? gt`Reopen to-do` : gt`Complete to-do`}
            className="mx-1"
          />
        ) : (
          <button
            type="button"
            tabIndex={-1}
            aria-label={gt`Zoom in`}
            className="group/bullet mx-1 flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-muted"
            onClick={() => props.onZoom(row)}
          >
            <span
              className={cn(
                "size-1.5 rounded-full bg-muted-foreground/60 group-hover/bullet:bg-foreground",
                // An empty line shows its bullet only while it is being written.
                value === "" && draft === null && "opacity-0",
              )}
            />
          </button>
        )}
        <input
          ref={inputRef}
          data-todo-input-key={row.key}
          aria-label={gt`To-do text`}
          className={cn(
            "min-w-0 flex-1 rounded-sm bg-transparent px-1 py-1 text-sm leading-5 outline-none placeholder:text-transparent focus:placeholder:text-placeholder focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
            completed && "text-muted-foreground line-through decoration-muted-foreground/70",
          )}
          placeholder={gt`Write something`}
          value={value}
          disabled={!canEdit}
          autoFocus={props.autoFocus}
          onChange={(event) => {
            const next = event.currentTarget.value;
            setDraft(next);
            setMention(
              findTodoMentionQuery(next, event.currentTarget.selectionStart ?? next.length),
            );
            setMentionIndex(0);
          }}
          onBlur={() => {
            setMention(null);
            if (skipBlurSave.current) {
              skipBlurSave.current = false;
              return;
            }
            saveDraft();
          }}
          onKeyDown={onKeyDown}
          onPaste={(event) => {
            const lines = parsePastedLines(event.clipboardData.getData("text/plain"));
            if (lines === null) return;
            event.preventDefault();
            const input = event.currentTarget;
            const start = input.selectionStart ?? input.value.length;
            const end = input.selectionEnd ?? start;
            skipBlurSave.current = true;
            setDraft(null);
            setMention(null);
            props.onPaste(
              row,
              { text: input.value.slice(0, start) + input.value.slice(end), caret: start },
              lines,
            );
          }}
        />
        {mention === null ? null : (
          <TodoMentionPicker
            candidates={mentionCandidates}
            activeIndex={activeMention}
            onPick={pickMention}
          />
        )}
        {row.todo.mentionThreadIds.map((threadId) => (
          <TodoMentionChip
            key={threadId}
            environmentId={row.environmentId}
            threadId={threadId}
            now={props.now}
            disabled={!canEdit}
            onRemove={() => props.onMentionRemove(row, threadId)}
          />
        ))}
      </div>
      <span className="flex shrink-0 items-center gap-1.5 pr-1 text-2xs text-muted-foreground">
        {row.todoChildCount > 0 ? (
          <span
            className="tabular-nums"
            aria-label={gt`${{ completed: row.completedChildCount }} of ${{ count: row.todoChildCount }} subtasks done`}
          >
            {row.completedChildCount}/{row.todoChildCount}
          </span>
        ) : null}
        {row.todo.remindAt !== null && !completed ? (
          <span
            className={cn(
              "inline-flex items-center gap-0.5 rounded-sm px-1 py-0.5 tabular-nums",
              row.todo.reminderFiredAt !== null
                ? "bg-warning/12 text-warning-foreground"
                : "bg-muted/70",
            )}
            aria-label={gt`Reminder ${{ time: formatRemindAt(row.todo.remindAt, props.today) }}`}
          >
            <BellIcon className="size-3" aria-hidden />
            {formatRemindAt(row.todo.remindAt, props.today)}
          </span>
        ) : null}
        {props.projectLabel !== null ? (
          <span className="max-w-28 truncate rounded-sm bg-muted/60 px-1 py-0.5">
            {props.projectLabel}
          </span>
        ) : null}
        {props.environmentLabel !== null ? (
          <span className="max-w-24 truncate rounded-sm bg-muted/40 px-1 py-0.5">
            {props.environmentLabel}
          </span>
        ) : null}
        {linkedThread !== null ? <TodoThreadChip shell={linkedThread} now={props.now} /> : null}
        {canEdit ? (
          <span className="flex items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
            <TodoSchedulePopover
              todo={row.todo}
              onChange={(patch) => props.onSchedule(row, patch)}
            />
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Zoom in`}
              onClick={() => props.onZoom(row)}
            >
              <Maximize2Icon />
            </Button>
            {linkedThread === null ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Turn into a thread`}
                title={gt`Turn into a thread`}
                onClick={() => props.onConvert(row)}
              >
                <MessageSquarePlusIcon />
              </Button>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Delete to-do`}
              onClick={() =>
                props.onCommand("delete", row.key, { text: value, caret: value.length })
              }
            >
              <Trash2Icon />
            </Button>
          </span>
        ) : null}
      </span>
    </li>
  );
}
