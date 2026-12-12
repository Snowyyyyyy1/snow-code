import type { MenuAction } from "@react-native-menu/menu";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveOutlineKey,
  type OutlineCommand,
  type OutlineRow,
} from "@t3tools/client-runtime/state/todoOutline";
import { parsePastedLines, type PastedLine } from "@t3tools/client-runtime/state/todoOutlineEdit";
import { findTodoLinks } from "@t3tools/client-runtime/state/todoLinks";
import {
  findTodoMentionQuery,
  removeTodoMentionQuery,
  stripTodoInlineMentions,
  type TodoMentionQuery,
} from "@t3tools/client-runtime/state/todoMention";
import {
  dayFromPreset,
  remindAtFromPreset,
  type DayPreset,
  type RemindAtPreset,
} from "@t3tools/client-runtime/state/todoReminders";
import type { IsoDate, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, type TextInputInstance, View } from "react-native";
import ReanimatedSwipeable from "react-native-gesture-handler/ReanimatedSwipeable";
import Reanimated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useQuietThreadShell } from "../../state/entities";
import { TodoDragHandle } from "./TodoDragHandle";
import { TodoMentionChip, TodoMentionPicker } from "./TodoMention";
import { TodoThreadChip } from "./TodoThreadChip";

export const INDENT_PER_LEVEL = 18;
/** Centres a guide line under the fold chevron of the level it belongs to. */
const GUIDE_OFFSET = 10;
const SWIPE_FAIL_OFFSET_Y: [number, number] = [-12, 12];
const CONVERT_PREFIX = "convert:";
const DAY_PREFIX = "day:";
const REMIND_PREFIX = "remind:";
const DAY_PRESETS: ReadonlyArray<DayPreset> = ["today", "tomorrow", "next-week"];
const REMIND_PRESETS: ReadonlyArray<RemindAtPreset> = [
  "in-1-hour",
  "this-evening",
  "tomorrow-morning",
];

export interface TodoSchedulePatch {
  readonly day?: IsoDate;
  readonly remindAt?: string | null;
}

/** What a line's field holds when it runs a command: its text as typed and where the caret is. */
export interface TodoRowInput {
  readonly text: string;
  readonly caret: number;
}

type MenuProjects = ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;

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

/** The thread a line was turned into, while that thread still exists. */
export function useLinkedThread(row: OutlineRow) {
  const shell = useQuietThreadShell(
    row.todo.threadId === null ? null : scopeThreadRef(row.environmentId, row.todo.threadId),
  );
  // A draft never sent, or a deleted thread, leaves no shell; converting again relinks.
  return shell !== null && shell.deletedAt === null ? shell : null;
}

/** A line's menu, opened by a long press on the line or from the keyboard toolbar. */
export function useTodoMenuActions(
  row: OutlineRow,
  projects: MenuProjects,
  linkedThread: boolean,
): MenuAction[] {
  const gt = useGT();
  const { todo } = row;
  const ownProject = projects.find((project) => project.id === todo.projectId);
  const convertTitle = gt`Turn into a thread`;
  const convertAction: MenuAction | null =
    linkedThread || projects.length === 0
      ? null
      : ownProject !== undefined
        ? { id: `${CONVERT_PREFIX}${ownProject.id}`, title: convertTitle, image: "bubble.left" }
        : {
            id: "convert",
            title: convertTitle,
            image: "bubble.left",
            subactions: projects.map((project) => ({
              id: `${CONVERT_PREFIX}${project.id}`,
              title: project.title,
            })),
          };
  const dayLabels: Record<DayPreset, string> = {
    today: gt({ context: "move a line to this day" })`Today`,
    tomorrow: gt({ context: "move a line to this day" })`Tomorrow`,
    "next-week": gt({ context: "move a line to this day" })`Next week`,
  };
  const remindLabels: Record<RemindAtPreset, string> = {
    "in-1-hour": gt`In 1 hour`,
    "this-evening": gt`This evening`,
    "tomorrow-morning": gt`Tomorrow morning`,
  };
  return [
    ...(convertAction === null ? [] : [convertAction]),
    todo.isTodo
      ? { id: "toggleTodo", title: gt`Make it a note`, image: "text.alignleft" }
      : { id: "toggleTodo", title: gt`Make it a to-do`, image: "checklist" },
    {
      id: "day",
      title: gt`Move to`,
      image: "calendar",
      subactions: DAY_PRESETS.map((preset) => ({
        id: `${DAY_PREFIX}${preset}`,
        title: dayLabels[preset],
      })),
    },
    {
      id: "remind",
      title: gt`Remind me`,
      image: "bell",
      subactions: [
        ...REMIND_PRESETS.map((preset) => ({
          id: `${REMIND_PREFIX}${preset}`,
          title: remindLabels[preset],
        })),
        ...(todo.remindAt === null
          ? []
          : [{ id: `${REMIND_PREFIX}clear`, title: gt`No reminder` }]),
      ],
    },
    { id: "zoom", title: gt`Zoom in`, image: "arrow.up.left.and.arrow.down.right" },
    { id: "select", title: gt`Select lines`, image: "checkmark.circle" },
    { id: "delete", title: gt`Delete`, image: "trash", attributes: { destructive: true } },
  ];
}

export interface TodoMenuHandlers {
  readonly onDelete: () => void;
  readonly onToggleTodo: () => void;
  readonly onConvert: (projectId: ProjectId) => void;
  readonly onSchedule: (patch: TodoSchedulePatch) => void;
  /** Shows the line as its own page. */
  readonly onZoom: () => void;
  /** Starts selecting lines, with this one selected. */
  readonly onSelect: () => void;
}

export function runTodoMenuAction(
  event: string,
  projects: MenuProjects,
  handlers: TodoMenuHandlers,
): void {
  const now = DateTime.setZone(DateTime.nowUnsafe(), DateTime.zoneMakeLocal());
  if (event.startsWith(DAY_PREFIX)) {
    const preset = DAY_PRESETS.find((candidate) => `${DAY_PREFIX}${candidate}` === event);
    if (preset !== undefined) handlers.onSchedule({ day: dayFromPreset(preset, now) });
    return;
  }
  if (event.startsWith(REMIND_PREFIX)) {
    const preset = REMIND_PRESETS.find((candidate) => `${REMIND_PREFIX}${candidate}` === event);
    handlers.onSchedule({
      remindAt: preset === undefined ? null : remindAtFromPreset(preset, now),
    });
    return;
  }
  if (event.startsWith(CONVERT_PREFIX)) {
    const project = projects.find(
      (candidate) => candidate.id === event.slice(CONVERT_PREFIX.length),
    );
    if (project !== undefined) handlers.onConvert(project.id);
    return;
  }
  if (event === "toggleTodo") handlers.onToggleTodo();
  if (event === "zoom") handlers.onZoom();
  if (event === "select") handlers.onSelect();
  if (event === "delete") handlers.onDelete();
}

/**
 * One line of a day page, laid out like the web outline: a fold slot, a square to-do box or a
 * note dot, then the text. The text is always a field, so a tap puts the caret where it lands.
 */
export function TodoRow(
  props: {
    readonly row: OutlineRow;
    readonly today: string;
    readonly now: string;
    readonly canEdit: boolean;
    readonly projectLabel: string | null;
    /** Projects in the line's environment a thread can start in. */
    readonly projects: MenuProjects;
    /** Set when the page wants this line focused with the caret after this many characters. */
    readonly focusCaret: number | null;
    readonly onFocused: (input: TodoRowInput) => void;
    readonly onInput: (input: TodoRowInput) => void;
    /** The field lost focus holding this text. */
    readonly onBlurred: (text: string) => void;
    readonly onCommand: (command: OutlineCommand, input: TodoRowInput) => void;
    /** Several lines pasted into the field; `input` is the field without the pasted text. */
    readonly onPaste: (input: TodoRowInput, lines: ReadonlyArray<PastedLine>) => void;
    /** Lines are being selected: a tap selects instead of editing. */
    readonly selecting: boolean;
    readonly selected: boolean;
    readonly onToggleSelected: () => void;
    /** Changes when the page undoes the field's unsaved typing. */
    readonly draftEpoch: number;
    readonly onToggleComplete: () => void;
    readonly onToggleCollapsed: () => void;
    readonly onOpenThread: () => void;
    /** The line is being dragged. */
    readonly dragging: boolean;
    /** Where a dragged line would land: a rule above or below this line, at this depth. */
    readonly drop: { readonly edge: "top" | "bottom"; readonly depth: number } | null;
    readonly onHeight: (height: number) => void;
    readonly onDragStart: () => void;
    readonly onDragMove: (translationX: number, translationY: number) => void;
    readonly onDragEnd: (translationX: number, translationY: number, cancelled: boolean) => void;
    /** The picked thread joins the line's mentions; `next` is the text without the `@query`. */
    readonly onMentionPick: (next: TodoRowInput, threadId: ThreadId) => void;
    readonly onMentionRemove: (threadId: ThreadId) => void;
    readonly onOpenMention: (threadId: ThreadId) => void;
  } & TodoMenuHandlers,
) {
  const gt = useGT();
  const { row, focusCaret } = props;
  const { todo } = row;
  const visibleTodoText = stripTodoInlineMentions(todo.text);
  const completed = todo.completedAt !== null;
  const [draft, setDraft] = useState<string | null>(null);
  const [seenEpoch, setSeenEpoch] = useState(props.draftEpoch);
  if (seenEpoch !== props.draftEpoch) {
    setSeenEpoch(props.draftEpoch);
    if (draft !== null) setDraft(visibleTodoText);
  }
  const text = draft ?? visibleTodoText;
  const links = findTodoLinks(text);
  const caret = useRef(0);
  // The text as the field last reported it; a selection change reads it to find an open `@query`.
  const latestText = useRef(text);
  const [mention, setMention] = useState<TodoMentionQuery | null>(null);
  const input = useRef<TextInputInstance>(null);
  const linkedThread = useLinkedThread(row);
  // A command already sent the typed text; the blur it causes must not send it again.
  const skipBlurSave = useRef(false);
  const actions = useTodoMenuActions(row, props.projects, linkedThread !== null);
  const dragY = useSharedValue(0);
  const dragStyle = useAnimatedStyle(() => ({ transform: [{ translateY: dragY.value }] }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves native focus and the caret into the field the page asked for; typing must not move it again
  useEffect(() => {
    if (focusCaret === null) return;
    caret.current = focusCaret;
    input.current?.focus();
    input.current?.setSelection(focusCaret, focusCaret);
  }, [focusCaret]);

  const run = (command: OutlineCommand) => {
    skipBlurSave.current = true;
    props.onCommand(command, { text, caret: caret.current });
  };

  const pickMention = (threadId: ThreadId) => {
    if (mention === null) return;
    setMention(null);
    setDraft(null);
    props.onMentionPick(removeTodoMentionQuery(latestText.current, mention), threadId);
  };

  const lineRow = (
    <View
      className={cn(
        "min-h-9 flex-row items-start pe-4",
        props.selected ? "bg-subtle-strong" : "bg-screen",
      )}
      style={{ paddingStart: 8 + row.depth * INDENT_PER_LEVEL }}
      pointerEvents={props.selecting ? "none" : "auto"}
    >
      {Array.from({ length: row.depth }, (_, level) => (
        <View
          key={level}
          className="absolute inset-y-0 w-px bg-border-subtle"
          style={{ start: 8 + level * INDENT_PER_LEVEL + GUIDE_OFFSET }}
        />
      ))}
      {props.drop === null ? null : (
        <View
          pointerEvents="none"
          className="absolute inset-x-0 h-0.5 rounded-full bg-primary"
          style={{
            top: props.drop.edge === "top" ? -1 : undefined,
            bottom: props.drop.edge === "bottom" ? -1 : undefined,
            start: 8 + props.drop.depth * INDENT_PER_LEVEL,
          }}
        />
      )}
      {props.selecting ? (
        <View className="h-9 w-7 items-center justify-center">
          <SymbolView
            name={props.selected ? "checkmark.circle.fill" : "circle"}
            size={18}
            tintColorClassName={props.selected ? "accent-primary" : "accent-icon-muted"}
          />
        </View>
      ) : null}
      {row.visibleChildCount > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={row.collapsed ? gt`Expand children` : gt`Collapse children`}
          hitSlop={8}
          onPress={props.onToggleCollapsed}
          className="h-9 w-5 items-center justify-center"
        >
          <SymbolView
            name={row.collapsed ? "chevron.right" : "chevron.down"}
            size={11}
            tintColorClassName="accent-icon-muted"
          />
        </Pressable>
      ) : (
        <View className="h-9 w-5" />
      )}
      {todo.isTodo ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: completed, disabled: !props.canEdit }}
          accessibilityLabel={completed ? gt`Reopen to-do` : gt`Complete to-do`}
          disabled={!props.canEdit}
          hitSlop={10}
          onPress={props.onToggleComplete}
          className="h-9 w-7 items-center justify-center"
        >
          <View
            className={cn(
              "size-[18px] items-center justify-center rounded-[5px] border-[1.5px] border-foreground-muted",
              completed && "bg-subtle-strong",
            )}
          >
            {completed ? (
              <SymbolView name="checkmark" size={11} tintColorClassName="accent-icon-muted" />
            ) : null}
          </View>
        </Pressable>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Zoom in`}
          hitSlop={6}
          onPress={props.onZoom}
          className="h-9 w-7 items-center justify-center"
        >
          <View
            className={cn(
              "size-1.5 rounded-full bg-foreground-muted",
              // An empty line shows its bullet only while it is being written.
              text === "" && draft === null && "opacity-0",
            )}
          />
        </Pressable>
      )}
      <AppTextInput
        ref={input}
        value={text}
        editable={props.canEdit}
        multiline
        scrollEnabled={false}
        submitBehavior="submit"
        accessibilityLabel={gt`Line text`}
        placeholder={draft === null ? undefined : gt`Write something`}
        onFocus={() => {
          skipBlurSave.current = false;
          latestText.current = visibleTodoText;
          setDraft(visibleTodoText);
          props.onFocused({ text: visibleTodoText, caret: caret.current });
        }}
        onBlur={() => {
          setDraft(null);
          setMention(null);
          if (skipBlurSave.current) skipBlurSave.current = false;
          else props.onBlurred(text === visibleTodoText ? todo.text : text);
        }}
        onChangeText={(next) => {
          latestText.current = next;
          // Return splits the line, so a newline in the field can only come from a paste.
          if (next.includes("\n")) {
            let start = 0;
            while (start < text.length && text[start] === next[start]) start++;
            let tail = 0;
            while (
              tail < text.length - start &&
              text[text.length - 1 - tail] === next[next.length - 1 - tail]
            ) {
              tail++;
            }
            const lines = parsePastedLines(next.slice(start, next.length - tail));
            if (lines !== null) {
              skipBlurSave.current = true;
              setDraft(visibleTodoText);
              props.onPaste(
                { text: text.slice(0, start) + text.slice(text.length - tail), caret: start },
                lines,
              );
              return;
            }
          }
          setDraft(next);
          props.onInput({ text: next, caret: caret.current });
        }}
        onSelectionChange={(event) => {
          caret.current = event.nativeEvent.selection.start;
          setMention(findTodoMentionQuery(latestText.current, caret.current));
          props.onInput({ text, caret: caret.current });
        }}
        onSubmitEditing={() => {
          setMention(null);
          run("split");
        }}
        onKeyPress={(event) => {
          const command = resolveOutlineKey({
            key: event.nativeEvent.key,
            mod: false,
            shift: false,
            alt: false,
            caretAtStart: caret.current === 0,
            empty: text === "",
          });
          if (command === "mergeUp" || command === "removeEmpty") run(command);
        }}
        className={cn(
          "min-h-9 flex-1 rounded-none border-0 bg-transparent px-1 py-2 text-base leading-5",
          completed ? "text-foreground-muted line-through" : "text-foreground",
        )}
      />
      {todo.mentionThreadIds.map((threadId) => (
        <TodoMentionChip
          key={threadId}
          environmentId={row.environmentId}
          threadId={threadId}
          now={props.now}
          disabled={!props.canEdit}
          onOpen={() => props.onOpenMention(threadId)}
          onRemove={() => props.onMentionRemove(threadId)}
        />
      ))}
      <View className="h-9 flex-row items-center gap-1.5">
        {row.todoChildCount > 0 ? (
          <Text className="text-xs tabular-nums text-foreground-muted">
            {row.completedChildCount}/{row.todoChildCount}
          </Text>
        ) : null}
        {todo.remindAt !== null && !completed ? (
          <Text
            className={cn(
              "rounded px-1 text-xs tabular-nums",
              todo.reminderFiredAt !== null
                ? "bg-warning/20 text-warning-foreground"
                : "bg-subtle text-foreground-muted",
            )}
            accessibilityLabel={gt`Reminder ${{ time: formatRemindAt(todo.remindAt, props.today) }}`}
          >
            {formatRemindAt(todo.remindAt, props.today)}
          </Text>
        ) : null}
        {linkedThread === null ? null : (
          <TodoThreadChip shell={linkedThread} now={props.now} onPress={props.onOpenThread} />
        )}
        {props.projectLabel === null ? null : (
          <Text className="max-w-24 text-xs text-foreground-muted" numberOfLines={1}>
            {props.projectLabel}
          </Text>
        )}
      </View>
    </View>
  );

  const line = (
    <View>
      {lineRow}
      {links.length === 0 ? null : (
        <View
          className="flex-row flex-wrap gap-1.5 pb-1 pe-4"
          style={{ paddingStart: 36 + row.depth * INDENT_PER_LEVEL }}
        >
          {links.map((link) => (
            <Pressable
              key={`${link.start}-${link.href}`}
              accessibilityRole="link"
              accessibilityLabel={link.display}
              onPress={() => void tryOpenWebLink(link.href, "external-link")}
              className="max-w-full rounded bg-subtle px-2 py-0.5"
            >
              <Text className="text-xs text-primary-text underline" numberOfLines={1}>
                {link.display}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      {mention === null ? null : (
        <TodoMentionPicker
          environmentId={row.environmentId}
          query={mention.query}
          mentionThreadIds={todo.mentionThreadIds}
          now={props.now}
          onPick={pickMention}
        />
      )}
    </View>
  );

  if (props.selecting) {
    return (
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: props.selected }}
        accessibilityLabel={visibleTodoText === "" ? gt`Untitled` : visibleTodoText}
        onPress={props.onToggleSelected}
      >
        {line}
      </Pressable>
    );
  }
  if (!props.canEdit) return line;
  // The handle sits beside the swipe and menu, not inside them, so a drag never opens either.
  return (
    <Reanimated.View
      onLayout={(event) => props.onHeight(event.nativeEvent.layout.height)}
      style={[dragStyle, props.dragging && { opacity: 0.6 }]}
      className="flex-row items-stretch"
    >
      <View className="flex-1">
        <ReanimatedSwipeable
          friction={1}
          rightThreshold={72}
          failOffsetY={SWIPE_FAIL_OFFSET_Y}
          overshootRight={false}
          onSwipeableOpen={(direction) => {
            // oxlint-disable-next-line typescript/no-unsafe-enum-comparison -- SwipeDirection.LEFT is the string "left" at runtime, and comparing the literal avoids a runtime import of the enum from the library's internal props module
            if (direction === "left") props.onDelete();
          }}
          renderRightActions={() => (
            <View className="w-24 items-center justify-center bg-danger">
              <SymbolView name="trash" size={20} tintColorClassName="accent-primary-foreground" />
            </View>
          )}
        >
          <Menu
            shouldOpenOnLongPress
            title={visibleTodoText}
            actions={actions}
            onPressAction={({ nativeEvent }) =>
              runTodoMenuAction(nativeEvent.event, props.projects, props)
            }
          >
            {line}
          </Menu>
        </ReanimatedSwipeable>
      </View>
      <TodoDragHandle
        title={visibleTodoText === "" ? gt`Untitled` : visibleTodoText}
        onStart={props.onDragStart}
        onMove={(translationX, translationY) => {
          dragY.set(translationY);
          props.onDragMove(translationX, translationY);
        }}
        onEnd={(translationX, translationY, cancelled) => {
          dragY.set(0);
          props.onDragEnd(translationX, translationY, cancelled);
        }}
        onStep={(command) => run(command)}
      />
    </Reanimated.View>
  );
}
