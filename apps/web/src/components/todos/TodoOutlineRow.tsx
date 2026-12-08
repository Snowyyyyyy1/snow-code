import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { T, useGT } from "gt-react";
import {
  BellIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CheckCircle2Icon,
  CircleIcon,
  CopyIcon,
  CornerDownRightIcon,
  EllipsisIcon,
  LinkIcon,
  Maximize2Icon,
  MessageSquarePlusIcon,
  Trash2Icon,
} from "lucide-react";
import {
  Fragment,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  memo,
  type MouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { cn, isMacPlatform } from "~/lib/utils";
import { ensureLocalApi } from "~/localApi";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "~/components/ui/menu";
import { useQuietThreadShell } from "~/state/entities";
import { todoEnvironment } from "~/state/todos";

import { TodoMediaEmbedCard } from "./TodoMediaEmbedCard";
import { TodoMentionChip, TodoMentionPicker, useTodoMentionCandidates } from "./TodoMentionPicker";
import { TodoSchedulePopover, type TodoSchedulePatch } from "./TodoSchedulePopover";
import { TodoThreadChip } from "./TodoThreadChip";
import {
  caretOffsetForGoalX,
  caretOffsetFromPoint,
  collectMountedChipHosts,
  getSelectionOffsets,
  isCaretOnEdgeVisualLine,
  linkHrefAtPoint,
  measureCaretRect,
  readEditableText,
  setCaretOffset,
  syncActiveLinkHighlights,
  syncEditableDom,
  type InlineMentionHost,
  type TodoCaretTarget,
  type TodoFocusRequest,
} from "./todoOutlineCaret";

import { findTodoLinks, parseTodoMediaEmbeds } from "@t3tools/client-runtime/state/todoLinks";
import {
  resolveOutlineKey,
  type OutlineCommand,
  type OutlineRow,
  type OutlineViewAction,
} from "@t3tools/client-runtime/state/todoOutline";
import { parsePastedLines, type PastedLine } from "@t3tools/client-runtime/state/todoOutlineEdit";
import {
  findTodoMentionQuery,
  insertInlineTodoMention,
  parseTodoInlineSegments,
  removeInlineMentionAtEditorEdge,
  removeInlineTodoMention,
  stripTodoInlineMentions,
  todoEditorLength,
  todoEditorOffsetToRawOffset,
  todoRawOffsetToEditorOffset,
  type TodoInlineSegment,
  type TodoMentionQuery,
} from "@t3tools/client-runtime/state/todoMention";
import type { ThreadId } from "@t3tools/contracts";

export type { TodoCaretTarget, TodoFocusRequest } from "./todoOutlineCaret";

export interface TodoRowKeyInput {
  readonly text: string;
  readonly caret: number;
  readonly goalX?: number;
}

function openTodoExternalUrl(href: string): void {
  void ensureLocalApi()
    .shell.openExternal(href)
    .catch(() => undefined);
}

function sameChipHosts(
  left: ReadonlyArray<InlineMentionHost>,
  right: ReadonlyArray<InlineMentionHost>,
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i]!.key !== right[i]!.key || left[i]!.element !== right[i]!.element) {
      return false;
    }
  }
  return true;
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

function isImeComposingKey(event: KeyboardEvent<HTMLElement>, composing: boolean): boolean {
  return (
    composing || event.nativeEvent.isComposing || event.key === "Process" || event.keyCode === 229
  );
}

function keyInlineSegments(
  segments: ReadonlyArray<TodoInlineSegment>,
): ReadonlyArray<{ readonly key: string; readonly segment: TodoInlineSegment }> {
  let offset = 0;
  const mentionCounts = new Map<ThreadId, number>();
  const keyed: Array<{ readonly key: string; readonly segment: TodoInlineSegment }> = [];
  for (const segment of segments) {
    if (segment.type === "text") {
      keyed.push({ key: `text-${offset}`, segment });
      offset += segment.text.length;
    } else {
      const count = mentionCounts.get(segment.threadId) ?? 0;
      mentionCounts.set(segment.threadId, count + 1);
      keyed.push({ key: `mention-${segment.threadId}-${count}`, segment });
      offset += 1;
    }
  }
  return keyed;
}

function renderTextWithLinks(text: string, keyPrefix: string) {
  const links = findTodoLinks(text);
  if (links.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const link of links) {
    if (link.start > cursor) {
      parts.push(
        <Fragment key={`${keyPrefix}-text-${cursor}`}>{text.slice(cursor, link.start)}</Fragment>,
      );
    }
    parts.push(
      <a
        key={`${keyPrefix}-link-${link.start}`}
        href={link.href}
        data-todo-link={link.href}
        target="_blank"
        rel="noopener noreferrer"
        draggable={false}
        className="cursor-pointer text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
        onMouseDown={(event) => {
          if (event.shiftKey || event.altKey) return;
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.preventDefault();
          if (event.shiftKey || event.altKey) return;
          event.stopPropagation();
          openTodoExternalUrl(link.href);
        }}
      >
        {link.display}
      </a>,
    );
    cursor = link.end;
  }
  if (cursor < text.length) {
    parts.push(<Fragment key={`${keyPrefix}-text-${cursor}`}>{text.slice(cursor)}</Fragment>);
  }
  return parts;
}

function TodoOutlineRowImpl(props: {
  readonly row: OutlineRow;
  readonly today: string;
  readonly now: string;
  readonly projectLabel: string | null;
  readonly environmentLabel: string | null;
  readonly isActive: boolean;
  readonly focus: TodoFocusRequest | null;
  readonly selected: boolean;
  readonly highlighted?: boolean;
  readonly virtualized?: boolean;
  readonly joinsPrevious?: boolean;
  readonly joinsNext?: boolean;
  readonly onActivate: (row: OutlineRow, caret: TodoCaretTarget) => void;
  readonly onDeactivate: (key: string) => void;
  readonly onStartDragSelect: (
    row: OutlineRow,
    startRawOffset: number,
    startEditorOffset: number,
    event: MouseEvent<HTMLElement>,
  ) => void;
  readonly onWatchCrossRowDrag: (row: OutlineRow, event: MouseEvent<HTMLElement>) => void;
  readonly onRegisterCommit: (key: string, commit: (() => void) | null) => void;
  readonly onClearGoalX: () => void;
  readonly onCommand: (
    command: OutlineCommand | OutlineViewAction,
    key: string,
    input: TodoRowKeyInput,
  ) => void;
  readonly onAddChild: (row: OutlineRow, text: string) => void;
  readonly onCopyItemLink: (row: OutlineRow) => void;
  readonly onCopyItem: (row: OutlineRow) => void;
  readonly onMakePlain: (row: OutlineRow) => void;
  readonly onTaskSyntax: (row: OutlineRow, text: string, completed: boolean, caret: number) => void;
  /** The picked thread replaces `@query` inline; caret lands right after the inserted chip. */
  readonly onMentionPick: (
    row: OutlineRow,
    next: { readonly text: string; readonly caret: number },
    threadId: ThreadId,
  ) => void;
  readonly onMentionRemove: (
    row: OutlineRow,
    threadId: ThreadId,
    nextText?: string,
    nextCaret?: number,
  ) => void;
  readonly onPaste: (
    row: OutlineRow,
    input: TodoRowKeyInput,
    lines: ReadonlyArray<PastedLine>,
  ) => void;
  readonly onHistory: (mode: "undo" | "redo") => void;
  readonly onZoom: (row: OutlineRow) => void;
  /** Shift-click extends the block selection to this row. */
  readonly onSelectTo: (row: OutlineRow) => void;
  /** Shift-arrow past this row's edge grows the block selection one row upward or downward. */
  readonly onExtendSelection: (row: OutlineRow, direction: "up" | "down") => void;
  readonly onTextCommit: (row: OutlineRow, text: string) => void;
  readonly onToggleComplete: (row: OutlineRow) => void;
  readonly onToggleCollapsed: (key: string, collapsed: boolean) => void;
  readonly onFocusHandled: (key: string) => void;
  readonly onConvert: (row: OutlineRow) => void;
  readonly onSchedule: (row: OutlineRow, patch: TodoSchedulePatch) => void;
}) {
  const { row, onFocusHandled, onRegisterCommit } = props;
  const gt = useGT();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const editableRef = useRef<HTMLSpanElement | null>(null);
  const isComposingRef = useRef(false);
  const draftRef = useRef<string | null>(null);
  const draftUndoRef = useRef<ReadonlyArray<{ readonly text: string; readonly caret: number }>>([]);
  const draftRedoRef = useRef<ReadonlyArray<{ readonly text: string; readonly caret: number }>>([]);
  const lastDraftInputAtRef = useRef(0);
  const [draft, setDraft] = useState<string | null>(null);
  const [chipHosts, setChipHosts] = useState<ReadonlyArray<InlineMentionHost>>([]);
  const [mention, setMention] = useState<TodoMentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [selectedLegacyMentionIndex, setSelectedLegacyMentionIndex] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<{ getBoundingClientRect: () => DOMRect } | null>(
    null,
  );
  const canEdit = useAtomValue(todoEnvironment.upsert.permissionAtom(row.environmentId));
  const completed = row.todo.completedAt !== null;
  const threadShell = useQuietThreadShell(
    row.todo.threadId === null ? null : scopeThreadRef(row.environmentId, row.todo.threadId),
  );
  // A draft never sent, or a deleted thread, leaves no shell; converting again relinks.
  const linkedThread = threadShell !== null && threadShell.deletedAt === null ? threadShell : null;
  const value = draft ?? row.todo.text;
  const isEditing = props.isActive && canEdit;
  const segments = parseTodoInlineSegments(value, row.todo.mentionThreadIds);
  const inlineSegments = segments.filter((segment) => segment.type === "text" || !segment.legacy);
  const keyedInlineSegments = keyInlineSegments(inlineSegments);
  const expectedInlineCount = inlineSegments.filter((seg) => seg.type === "mention").length;
  const legacyMentionIds = segments
    .filter(
      (segment): segment is Extract<(typeof segments)[number], { readonly type: "mention" }> =>
        segment.type === "mention" && segment.legacy,
    )
    .map((segment) => segment.threadId);
  const mediaEmbeds = parseTodoMediaEmbeds(stripTodoInlineMentions(value));

  const mentionCandidates = useTodoMentionCandidates(
    row.environmentId,
    isEditing ? (mention?.query ?? null) : null,
    row.todo.mentionThreadIds,
    props.now,
  );
  const activeMention = Math.min(mentionIndex, Math.max(mentionCandidates.length - 1, 0));
  const activeLegacyChip =
    selectedLegacyMentionIndex === null || legacyMentionIds.length === 0
      ? null
      : Math.min(selectedLegacyMentionIndex, legacyMentionIds.length - 1);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: row.key, disabled: !canEdit });

  const focus = isEditing && props.focus?.key === row.key ? props.focus : null;

  const setDraftValue = (next: string | null) => {
    draftRef.current = next;
    setDraft(next);
  };

  const updateChipHosts = (nextHosts: ReadonlyArray<InlineMentionHost>) => {
    setChipHosts((previous) => (sameChipHosts(previous, nextHosts) ? previous : nextHosts));
  };

  const saveDraft = () => {
    const pending = draftRef.current;
    draftRef.current = null;
    draftUndoRef.current = [];
    draftRedoRef.current = [];
    lastDraftInputAtRef.current = 0;
    setDraft(null);
    if (pending !== null && pending !== row.todo.text) {
      props.onTextCommit(row, pending);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the active row's imperative draft flush so parent row switches never drop unsaved typing.
  useLayoutEffect(() => {
    if (!isEditing) return;
    onRegisterCommit(row.key, saveDraft);
    return () => {
      onRegisterCommit(row.key, null);
    };
  }, [isEditing, onRegisterCommit, row.key, saveDraft]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the contentEditable DOM nodes, link highlights, and caret synced with external updates and explicit focus requests.
  useLayoutEffect(() => {
    if (!isEditing) return;
    const editable = editableRef.current;
    if (editable === null) return;
    let syncedDom = false;
    const domMatchesText = readEditableText(editable) === value;
    const mountedHosts = collectMountedChipHosts(editable);
    let nextHosts = mountedHosts;
    if (
      !isComposingRef.current &&
      (!domMatchesText || mountedHosts.length !== expectedInlineCount)
    ) {
      nextHosts = syncEditableDom(editable, value);
      syncedDom = true;
    }
    setChipHosts((previous) => (sameChipHosts(previous, nextHosts) ? previous : nextHosts));
    syncActiveLinkHighlights(editable);

    if (focus === null) {
      if (syncedDom && document.activeElement === editable) {
        setCaretOffset(editable, todoEditorLength(value));
      }
      return () => {
        syncActiveLinkHighlights(null);
      };
    }

    editable.focus({ preventScroll: true });
    editable.scrollIntoView?.({ block: "nearest" });
    const targetEditorOffset =
      focus.caret === "start"
        ? 0
        : focus.caret === "end"
          ? todoEditorLength(value)
          : typeof focus.caret === "number"
            ? todoRawOffsetToEditorOffset(value, focus.caret)
            : caretOffsetForGoalX(editable, focus.caret.goalX, focus.caret.edge);
    setCaretOffset(editable, targetEditorOffset);
    onFocusHandled(row.key);
    return () => {
      syncActiveLinkHighlights(null);
    };
  }, [expectedInlineCount, focus, isEditing, onFocusHandled, row.key, value]);

  const currentEditableText = () => {
    const editable = editableRef.current;
    return editable === null ? (draftRef.current ?? row.todo.text) : readEditableText(editable);
  };

  const pickMention = (threadId: ThreadId) => {
    if (mention === null) return;
    const next = insertInlineTodoMention(currentEditableText(), mention, threadId);
    setDraftValue(null);
    setMention(null);
    setSelectedLegacyMentionIndex(null);
    props.onMentionPick(row, next, threadId);
  };

  const removeInlineChip = (threadId: ThreadId) => {
    const currentText = currentEditableText();
    const nextText = removeInlineTodoMention(currentText, threadId);
    setDraftValue(null);
    setMention(null);
    props.onMentionRemove(row, threadId, nextText);
  };

  const syncFromEditable = (editable: HTMLElement) => {
    const next = readEditableText(editable);
    const mounted = collectMountedChipHosts(editable);
    updateChipHosts(mounted);
    syncActiveLinkHighlights(editable);
    const sel = getSelectionOffsets(editable);
    const editorCaret = sel?.start ?? todoEditorLength(next);
    const rawCaret = todoEditorOffsetToRawOffset(next, editorCaret);
    const taskPrefix = /^\[([ xX]?)\]\s+/.exec(next);
    if (!row.todo.isTodo && taskPrefix !== null) {
      const stripped = next.slice(taskPrefix[0].length);
      const nextCaret = Math.max(0, rawCaret - taskPrefix[0].length);
      setDraftValue(null);
      draftUndoRef.current = [];
      draftRedoRef.current = [];
      const nextHosts = syncEditableDom(editable, stripped);
      updateChipHosts(nextHosts);
      syncActiveLinkHighlights(editable);
      setCaretOffset(
        editable,
        Math.min(todoRawOffsetToEditorOffset(stripped, nextCaret), todoEditorLength(stripped)),
      );
      setMention(null);
      props.onTaskSyntax(row, stripped, /x/i.test(taskPrefix[1] ?? ""), nextCaret);
      return;
    }
    const previous = draftRef.current ?? row.todo.text;
    if (next !== previous) {
      // oxlint-disable-next-line react/purity -- typing undo groups use wall-clock idle time in the input event path.
      const now = Date.now();
      if (now - lastDraftInputAtRef.current > 1000) {
        draftUndoRef.current = [...draftUndoRef.current, { text: previous, caret: rawCaret }].slice(
          -100,
        );
      }
      lastDraftInputAtRef.current = now;
      draftRedoRef.current = [];
    }
    setDraftValue(next);
    setSelectedLegacyMentionIndex(null);
    props.onClearGoalX();
    setMention(findTodoMentionQuery(next, rawCaret));
    setMentionIndex(0);
  };

  const onInput = () => {
    if (isComposingRef.current) return;
    const editable = editableRef.current;
    if (editable === null) return;
    syncFromEditable(editable);
  };

  const onCompositionStart = () => {
    isComposingRef.current = true;
    setMention(null);
    setSelectedLegacyMentionIndex(null);
  };

  const onCompositionEnd = () => {
    isComposingRef.current = false;
    const editable = editableRef.current;
    if (editable === null) return;
    syncFromEditable(editable);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (isImeComposingKey(event, isComposingRef.current)) return;

    const editable = event.currentTarget;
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

    if (activeLegacyChip !== null) {
      if (event.key === "Backspace" || event.key === "Delete") {
        event.preventDefault();
        event.stopPropagation();
        const threadId = legacyMentionIds[activeLegacyChip];
        if (threadId !== undefined) {
          const remaining = legacyMentionIds.length - 1;
          setSelectedLegacyMentionIndex(
            remaining <= 0 ? null : Math.min(activeLegacyChip, remaining - 1),
          );
          props.onMentionRemove(row, threadId);
        }
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (activeLegacyChip > 0) {
          setSelectedLegacyMentionIndex(activeLegacyChip - 1);
        } else {
          setSelectedLegacyMentionIndex(null);
          setCaretOffset(editable, todoEditorLength(readEditableText(editable)));
        }
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (activeLegacyChip < legacyMentionIds.length - 1) {
          setSelectedLegacyMentionIndex(activeLegacyChip + 1);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSelectedLegacyMentionIndex(null);
        return;
      }
      if (!mod && !event.altKey) {
        setSelectedLegacyMentionIndex(null);
      }
    }

    if (mod && !event.altKey && (letter === "z" || (letter === "y" && !mac))) {
      event.preventDefault();
      const redoing = letter === "y" || event.shiftKey;
      const pending = draftRef.current;
      const restoreDraft = (snapshot: { readonly text: string; readonly caret: number }) => {
        draftRef.current = snapshot.text;
        setDraft(snapshot.text);
        const nextHosts = syncEditableDom(editable, snapshot.text);
        updateChipHosts(nextHosts);
        syncActiveLinkHighlights(editable);
        setCaretOffset(
          editable,
          Math.min(
            todoRawOffsetToEditorOffset(snapshot.text, snapshot.caret),
            todoEditorLength(snapshot.text),
          ),
        );
        setMention(null);
      };
      if (redoing) {
        const snapshot = draftRedoRef.current.at(-1);
        if (snapshot !== undefined && pending !== null) {
          draftRedoRef.current = draftRedoRef.current.slice(0, -1);
          draftUndoRef.current = [
            ...draftUndoRef.current,
            { text: pending, caret: getSelectionOffsets(editable)?.start ?? 0 },
          ].slice(-100);
          restoreDraft(snapshot);
          return;
        }
      } else if (pending !== null && pending !== row.todo.text) {
        const snapshot = draftUndoRef.current.at(-1);
        draftRedoRef.current = [
          ...draftRedoRef.current,
          { text: pending, caret: getSelectionOffsets(editable)?.start ?? 0 },
        ].slice(-100);
        if (snapshot !== undefined) {
          draftUndoRef.current = draftUndoRef.current.slice(0, -1);
          restoreDraft(snapshot);
        } else {
          restoreDraft({ text: row.todo.text, caret: todoEditorLength(row.todo.text) });
        }
        return;
      }
      saveDraft();
      props.onHistory(redoing ? "redo" : "undo");
      return;
    }

    const text = readEditableText(editable);
    const totalEditorLen = todoEditorLength(text);
    const sel = getSelectionOffsets(editable) ?? {
      start: totalEditorLen,
      end: totalEditorLen,
      collapsed: true,
    };

    // Atomic removal when Backspace / Delete sits directly beside an inline mention chip.
    if (!mod && !event.shiftKey && !event.altKey && sel.collapsed) {
      if (event.key === "Backspace") {
        const removed = removeInlineMentionAtEditorEdge(text, sel.start, "backward");
        if (removed !== null) {
          event.preventDefault();
          event.stopPropagation();
          setDraftValue(null);
          setMention(null);
          props.onMentionRemove(row, removed.removedThreadId, removed.text, removed.caret);
          return;
        }
      }
      if (event.key === "Delete") {
        const removed = removeInlineMentionAtEditorEdge(text, sel.start, "forward");
        if (removed !== null) {
          event.preventDefault();
          event.stopPropagation();
          setDraftValue(null);
          setMention(null);
          props.onMentionRemove(row, removed.removedThreadId, removed.text, removed.caret);
          return;
        }
      }
    }

    const caretAtStart = sel.collapsed && sel.start === 0;
    const caretAtEnd = sel.collapsed && sel.end === totalEditorLen;

    if (mod && !event.altKey && !event.shiftKey && letter === "a") {
      if (sel.start === 0 && sel.end === totalEditorLen) {
        event.preventDefault();
        saveDraft();
        props.onSelectTo(row);
        return;
      }
      return;
    }

    if (!mod && !event.altKey && event.shiftKey && event.key === "ArrowUp" && caretAtStart) {
      event.preventDefault();
      saveDraft();
      props.onExtendSelection(row, "up");
      return;
    }
    if (!mod && !event.altKey && event.shiftKey && event.key === "ArrowDown" && caretAtEnd) {
      event.preventDefault();
      saveDraft();
      props.onExtendSelection(row, "down");
      return;
    }

    if (
      event.key === "ArrowRight" &&
      !mod &&
      !event.shiftKey &&
      !event.altKey &&
      caretAtEnd &&
      legacyMentionIds.length > 0
    ) {
      event.preventDefault();
      props.onClearGoalX();
      setSelectedLegacyMentionIndex(0);
      return;
    }

    if (
      event.key === "Backspace" &&
      !mod &&
      !event.shiftKey &&
      !event.altKey &&
      caretAtStart &&
      text === "" &&
      legacyMentionIds.length > 0
    ) {
      event.preventDefault();
      event.stopPropagation();
      props.onMentionRemove(row, legacyMentionIds.at(-1)!);
      return;
    }

    if (
      event.key === "Delete" &&
      !mod &&
      !event.shiftKey &&
      !event.altKey &&
      caretAtEnd &&
      legacyMentionIds.length > 0
    ) {
      event.preventDefault();
      event.stopPropagation();
      props.onMentionRemove(row, legacyMentionIds[0]!);
      return;
    }

    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") {
      props.onClearGoalX();
    }

    const command = resolveOutlineKey({
      key: event.key,
      mod,
      shift: event.shiftKey,
      alt: event.altKey,
      caretAtStart,
      caretAtEnd,
      empty: text === "",
    });
    if (command === null) return;

    if (command === "focusPrevious" && !isCaretOnEdgeVisualLine(editable, "top")) {
      return;
    }
    if (command === "focusNext" && !isCaretOnEdgeVisualLine(editable, "bottom")) {
      return;
    }

    const goalX =
      command === "focusPrevious" || command === "focusNext"
        ? (measureCaretRect(editable)?.left ?? undefined)
        : undefined;

    event.preventDefault();
    event.stopPropagation();
    setDraftValue(null);
    setMention(null);
    setSelectedLegacyMentionIndex(null);
    props.onCommand(command, row.key, {
      text,
      caret: todoEditorOffsetToRawOffset(text, sel.start),
      ...(goalX === undefined ? {} : { goalX }),
    });
  };

  const onPaste = (event: ClipboardEvent<HTMLSpanElement>) => {
    const plain = event.clipboardData.getData("text/plain");
    const editable = event.currentTarget;
    const text = readEditableText(editable);
    const totalEditorLen = todoEditorLength(text);
    const sel = getSelectionOffsets(editable) ?? {
      start: totalEditorLen,
      end: totalEditorLen,
      collapsed: true,
    };
    const rawStart = todoEditorOffsetToRawOffset(text, sel.start);
    const rawEnd = todoEditorOffsetToRawOffset(text, sel.end);
    const lines = parsePastedLines(plain);
    event.preventDefault();
    if (lines !== null) {
      setDraftValue(null);
      setMention(null);
      setSelectedLegacyMentionIndex(null);
      props.onPaste(
        row,
        { text: text.slice(0, rawStart) + text.slice(rawEnd), caret: rawStart },
        lines,
      );
      return;
    }
    const inserted = plain.replace(/\r?\n/g, " ");
    const nextText = text.slice(0, rawStart) + inserted + text.slice(rawEnd);
    const nextRawCaret = rawStart + inserted.length;
    const nextHosts = syncEditableDom(editable, nextText);
    updateChipHosts(nextHosts);
    syncActiveLinkHighlights(editable);
    setCaretOffset(editable, todoRawOffsetToEditorOffset(nextText, nextRawCaret));
    setDraftValue(nextText);
    setSelectedLegacyMentionIndex(null);
    props.onClearGoalX();
    setMention(findTodoMentionQuery(nextText, nextRawCaret));
    setMentionIndex(0);
  };

  const onContentMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.shiftKey || !canEdit) return;
    if (
      event.target instanceof Element &&
      event.target.closest("[data-todo-mention-id], [data-todo-link]") !== null
    ) {
      return;
    }
    props.onClearGoalX();
    setSelectedLegacyMentionIndex(null);

    if (!isEditing) {
      const container = contentRef.current;
      const editorOffset =
        container === null
          ? todoEditorLength(value)
          : caretOffsetFromPoint(container, event.clientX, event.clientY);
      const rawOffset = todoEditorOffsetToRawOffset(value, editorOffset);
      event.preventDefault();
      props.onStartDragSelect(row, rawOffset, editorOffset, event);
      return;
    }

    const editable = editableRef.current;
    const mac = isMacPlatform(navigator.platform);
    const mod = mac ? event.metaKey : event.ctrlKey;
    if (mod && editable !== null) {
      const href = linkHrefAtPoint(editable, event.clientX, event.clientY);
      if (href !== null) {
        event.preventDefault();
        event.stopPropagation();
        saveDraft();
        openTodoExternalUrl(href);
        return;
      }
    }

    if (editable !== null && event.target === contentRef.current) {
      event.preventDefault();
      const offset = caretOffsetFromPoint(editable, event.clientX, event.clientY);
      editable.focus({ preventScroll: true });
      setCaretOffset(editable, offset);
    }
    props.onWatchCrossRowDrag(row, event);
  };

  const legacyMentionChips = legacyMentionIds.map((threadId, index) => (
    <span
      key={threadId}
      contentEditable={false}
      data-todo-legacy-mention-id={threadId}
      className="ms-1 inline-flex align-middle"
    >
      <TodoMentionChip
        environmentId={row.environmentId}
        threadId={threadId}
        now={props.now}
        disabled={!canEdit}
        selected={isEditing && activeLegacyChip === index}
        onBeforeOpen={saveDraft}
        onRemove={() => props.onMentionRemove(row, threadId)}
      />
    </span>
  ));

  return (
    <li
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        ...(props.virtualized === true
          ? { contentVisibility: "auto", containIntrinsicSize: "32px" }
          : {}),
      }}

      aria-selected={props.selected}
      data-todo-row-key={row.key}
      data-todo-active={isEditing ? "" : undefined}
      data-todo-highlighted={props.highlighted ? "" : undefined}
      className={cn(
        "group relative flex min-h-8 items-start gap-1 rounded-md px-1 py-0.5 outline-none transition-colors duration-500",
        props.joinsPrevious && "rounded-t-none",
        props.joinsNext && "rounded-b-none",
        props.selected && "bg-primary/12 hover:bg-primary/16",
        props.highlighted && !props.selected && "bg-primary/10 ring-1 ring-primary/30",
        isDragging && "z-20 bg-background shadow-lg ring-1 ring-border",
      )}
      onContextMenu={(event) => {
        if (!canEdit) return;
        event.preventDefault();
        event.stopPropagation();
        const x = event.clientX;
        const y = event.clientY;
        setMenuAnchor({ getBoundingClientRect: () => new DOMRect(x, y, 0, 0) });
        setMenuOpen(true);
      }}
      onMouseDown={(event) => {
        if (event.shiftKey) {
          event.preventDefault();
          props.onSelectTo(row);
          return;
        }
        if (event.button !== 0 || !canEdit) return;
        if (
          event.target instanceof Element &&
          event.target.closest(
            "button, a, input, [role='checkbox'], [data-todo-content-key], [data-todo-drag-handle], [data-todo-mention-id], [data-todo-media-embed]",
          ) !== null
        ) {
          return;
        }
        event.preventDefault();
        props.onActivate(row, "end");
      }}
    >
      {Array.from({ length: row.depth }, (_, level) => (
        <span
          key={level}
          aria-hidden
          className="pointer-events-none absolute inset-y-0 w-px bg-border/70"
          style={{ left: `calc(${level * 18}px + 34px)` }}
        />
      ))}
      <div
        className="flex min-w-0 flex-1 items-start"
        style={{ paddingLeft: `${row.depth * 18}px` }}
      >
        <span className="relative flex h-7 w-[34px] shrink-0 items-center">
          {row.visibleChildCount > 0 ? (
            <button
              type="button"
              aria-label={row.collapsed ? gt`Expand children` : gt`Collapse children`}
              className={cn(
                "absolute -left-3.5 flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 outline-none transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover:opacity-100",
                row.collapsed && "opacity-100",
              )}
              onClick={() => props.onToggleCollapsed(row.key, !row.collapsed)}
            >
              {row.collapsed ? (
                <ChevronRightIcon className="size-3" />
              ) : (
                <ChevronDownIcon className="size-3" />
              )}
            </button>
          ) : null}
          <button
            ref={setActivatorNodeRef}
            data-todo-drag-handle=""
            {...attributes}
            {...listeners}
            type="button"
            tabIndex={-1}
            aria-label={gt`Zoom in`}
            className="group/bullet absolute left-0 flex size-4 shrink-0 cursor-grab touch-none items-center justify-center rounded-full outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
            onClick={(event) => {
              if (isDragging) return;
              event.stopPropagation();
              saveDraft();
              props.onZoom(row);
            }}
          >
            <span
              className={cn(
                "size-1.5 rounded-full bg-muted-foreground/60 group-hover/bullet:bg-foreground",
                value === "" && !isEditing && "opacity-0",
              )}
            />
          </button>
          {row.todo.isTodo ? (
            <Checkbox
              checked={completed}
              onCheckedChange={() => props.onToggleComplete(row)}
              disabled={!canEdit}
              aria-label={completed ? gt`Reopen to-do` : gt`Complete to-do`}
              className="absolute left-[18px] size-3.5"
            />
          ) : null}
        </span>
        <div className="min-w-0 flex-1">
          <div
            ref={contentRef}
            data-todo-content-key={row.key}
            onMouseDown={onContentMouseDown}
            className={cn(
              "relative min-h-7 min-w-0 px-1 py-1 text-sm leading-5 whitespace-pre-wrap [overflow-wrap:anywhere] outline-none",
              canEdit ? "cursor-text" : "cursor-default",
              completed && "text-muted-foreground line-through decoration-muted-foreground/70",
            )}
          >
            {isEditing ? (
              <>
                {value === "" && legacyMentionIds.length === 0 ? (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute inset-x-1 top-1 select-none text-placeholder"
                  >
                    {gt`Write something`}
                  </span>
                ) : null}
                <span
                  ref={editableRef}
                  contentEditable
                  suppressContentEditableWarning
                  role="textbox"
                  aria-multiline="true"
                  aria-label={gt`To-do text`}
                  data-todo-input-key={row.key}
                  className={cn(
                    "outline-none",
                    legacyMentionIds.length === 0
                      ? "block min-h-5 w-full"
                      : value === ""
                        ? "inline-block min-h-5 min-w-0.5 align-baseline"
                        : "inline",
                  )}
                  onInput={onInput}
                  onCompositionStart={onCompositionStart}
                  onCompositionEnd={onCompositionEnd}
                  onKeyDown={onKeyDown}
                  onPaste={onPaste}
                  onBlur={() => {
                    setMention(null);
                    setSelectedLegacyMentionIndex(null);
                    setChipHosts([]);
                    saveDraft();
                    props.onDeactivate(row.key);
                  }}
                />
                {chipHosts.map((host) =>
                  createPortal(
                    <TodoMentionChip
                      environmentId={row.environmentId}
                      threadId={host.threadId}
                      now={props.now}
                      disabled={!canEdit}
                      onBeforeOpen={saveDraft}
                      onRemove={() => removeInlineChip(host.threadId)}
                    />,
                    host.element,
                    host.key,
                  ),
                )}
                {legacyMentionChips}
              </>
            ) : (
              <>
                {keyedInlineSegments.length === 0 ? (
                  legacyMentionIds.length === 0 ? (
                    <span aria-hidden className="inline-block min-h-5" />
                  ) : null
                ) : (
                  keyedInlineSegments.map(({ key, segment }) =>
                    segment.type === "text" ? (
                      <Fragment key={key}>{renderTextWithLinks(segment.text, key)}</Fragment>
                    ) : (
                      <span
                        key={key}
                        contentEditable={false}
                        data-todo-inline-mention-id={segment.threadId}
                        className="mx-0.5 inline-flex align-middle select-none"
                      >
                        <TodoMentionChip
                          environmentId={row.environmentId}
                          threadId={segment.threadId}
                          now={props.now}
                          disabled={!canEdit}
                          onBeforeOpen={saveDraft}
                          onRemove={() => removeInlineChip(segment.threadId)}
                        />
                      </span>
                    ),
                  )
                )}
                {legacyMentionChips}
              </>
            )}
          </div>
          {mediaEmbeds.length === 0 ? null : (
            <div className="px-1 pb-1">
              {mediaEmbeds.map((embed) => (
                <TodoMediaEmbedCard
                  key={embed.key}
                  embed={embed}
                  onOpenExternal={openTodoExternalUrl}
                />
              ))}
            </div>
          )}
        </div>
        {isEditing && mention !== null ? (
          <TodoMentionPicker
            candidates={mentionCandidates}
            activeIndex={activeMention}
            onPick={pickMention}
          />
        ) : null}
      </div>
      <span className="flex h-7 shrink-0 items-center gap-1.5 pr-1 text-2xs text-muted-foreground">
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
        {linkedThread !== null ? (
          <TodoThreadChip shell={linkedThread} now={props.now} onClick={saveDraft} />
        ) : null}
        {canEdit ? (
          <span className="flex items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
            <TodoSchedulePopover
              todo={row.todo}
              onChange={(patch) => {
                saveDraft();
                props.onSchedule(row, patch);
              }}
            />
            <Menu
              open={menuOpen}
              onOpenChange={(open) => {
                setMenuOpen(open);
                if (!open) setMenuAnchor(null);
              }}
            >
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Row actions`}
                    title={gt`Row actions`}
                  />
                }
              >
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup align="end" anchor={menuAnchor ?? undefined}>
                <MenuItem
                  onClick={() => {
                    saveDraft();
                    props.onZoom(row);
                  }}
                >
                  <Maximize2Icon className="size-3.5" aria-hidden />
                  <T>Zoom in</T>
                  <MenuShortcut>⌘.</MenuShortcut>
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    const text = currentEditableText();
                    setDraftValue(null);
                    props.onCommand("cycleTodo", row.key, { text, caret: text.length });
                  }}
                >
                  {row.todo.isTodo ? (
                    <CheckCircle2Icon className="size-3.5" aria-hidden />
                  ) : (
                    <CircleIcon className="size-3.5" aria-hidden />
                  )}
                  {!row.todo.isTodo ? (
                    <T>Make to-do</T>
                  ) : completed ? (
                    <T>Make plain note</T>
                  ) : (
                    <T>Mark done</T>
                  )}
                  <MenuShortcut>⌘↵</MenuShortcut>
                </MenuItem>
                {row.todo.isTodo && !completed ? (
                  <MenuItem
                    onClick={() => {
                      saveDraft();
                      props.onMakePlain(row);
                    }}
                  >
                    <CircleIcon className="size-3.5" aria-hidden />
                    <T>Make plain note</T>
                  </MenuItem>
                ) : null}
                <MenuSeparator />
                <MenuItem
                  onClick={() => {
                    const text = currentEditableText();
                    setDraftValue(null);
                    props.onAddChild(row, text);
                  }}
                >
                  <CornerDownRightIcon className="size-3.5" aria-hidden />
                  <T>Add child</T>
                  <MenuShortcut>↵</MenuShortcut>
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    saveDraft();
                    props.onCopyItem(row);
                  }}
                >
                  <CopyIcon className="size-3.5" aria-hidden />
                  <T>Copy</T>
                  <MenuShortcut>⌘C</MenuShortcut>
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    saveDraft();
                    props.onCopyItemLink(row);
                  }}
                >
                  <LinkIcon className="size-3.5" aria-hidden />
                  <T>Copy link</T>
                </MenuItem>
                {row.day === props.today ? null : (
                  <MenuItem
                    onClick={() => {
                      saveDraft();
                      props.onSchedule(row, { day: props.today });
                    }}
                  >
                    <CheckCircle2Icon className="size-3.5" aria-hidden />
                    <T>Move to today</T>
                  </MenuItem>
                )}
                {linkedThread === null ? (
                  <MenuItem
                    onClick={() => {
                      saveDraft();
                      props.onConvert(row);
                    }}
                  >
                    <MessageSquarePlusIcon className="size-3.5" aria-hidden />
                    <T>Convert to thread</T>
                  </MenuItem>
                ) : null}
                <MenuSeparator />
                <MenuItem
                  variant="destructive"
                  onClick={() => {
                    const text = currentEditableText();
                    setDraftValue(null);
                    props.onCommand("delete", row.key, { text, caret: text.length });
                  }}
                >
                  <Trash2Icon className="size-3.5" aria-hidden />
                  <T>Delete</T>
                  <MenuShortcut>⌫</MenuShortcut>
                </MenuItem>
              </MenuPopup>
            </Menu>
          </span>
        ) : null}
      </span>
    </li>
  );
}

export const TodoOutlineRow = memo(TodoOutlineRowImpl);
