import type { MenuAction } from "@react-native-menu/menu";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveOutlineKey,
  type OutlineCommand,
  type OutlineRow,
} from "@t3tools/client-runtime/state/todoOutline";
import {
  dayFromPreset,
  remindAtFromPreset,
  type DayPreset,
  type RemindAtPreset,
} from "@t3tools/client-runtime/state/todoReminders";
import type { IsoDate, ProjectId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, type TextInputInstance, View } from "react-native";
import ReanimatedSwipeable from "react-native-gesture-handler/ReanimatedSwipeable";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { useQuietThreadShell } from "../../state/entities";
import { TodoThreadChip } from "./TodoThreadChip";

const INDENT_PER_LEVEL = 18;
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
    { id: "delete", title: gt`Delete`, image: "trash", attributes: { destructive: true } },
  ];
}

export interface TodoMenuHandlers {
  readonly onDelete: () => void;
  readonly onToggleTodo: () => void;
  readonly onConvert: (projectId: ProjectId) => void;
  readonly onSchedule: (patch: TodoSchedulePatch) => void;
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
    readonly onToggleComplete: () => void;
    readonly onToggleCollapsed: () => void;
    readonly onOpenThread: () => void;
  } & TodoMenuHandlers,
) {
  const gt = useGT();
  const { row, focusCaret } = props;
  const { todo } = row;
  const completed = todo.completedAt !== null;
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? todo.text;
  const caret = useRef(0);
  const input = useRef<TextInputInstance>(null);
  const linkedThread = useLinkedThread(row);
  // A command already sent the typed text; the blur it causes must not send it again.
  const skipBlurSave = useRef(false);
  const actions = useTodoMenuActions(row, props.projects, linkedThread !== null);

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

  const line = (
    <View
      className="min-h-9 flex-row items-start bg-screen pe-4"
      style={{ paddingStart: 8 + row.depth * INDENT_PER_LEVEL }}
    >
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
        <View className="h-9 w-7 items-center justify-center">
          <View className="size-1.5 rounded-full bg-foreground-muted" />
        </View>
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
          setDraft(todo.text);
          props.onFocused({ text: todo.text, caret: caret.current });
        }}
        onBlur={() => {
          setDraft(null);
          if (skipBlurSave.current) skipBlurSave.current = false;
          else props.onBlurred(text);
        }}
        onChangeText={(next) => {
          setDraft(next);
          props.onInput({ text: next, caret: caret.current });
        }}
        onSelectionChange={(event) => {
          caret.current = event.nativeEvent.selection.start;
          props.onInput({ text, caret: caret.current });
        }}
        onSubmitEditing={() => run("split")}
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

  if (!props.canEdit) return line;
  return (
    <ReanimatedSwipeable
      friction={1}
      rightThreshold={72}
      failOffsetY={SWIPE_FAIL_OFFSET_Y}
      overshootRight={false}
      onSwipeableOpen={(direction) => {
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
        title={todo.text}
        actions={actions}
        onPressAction={({ nativeEvent }) =>
          runTodoMenuAction(nativeEvent.event, props.projects, props)
        }
      >
        {line}
      </Menu>
    </ReanimatedSwipeable>
  );
}
