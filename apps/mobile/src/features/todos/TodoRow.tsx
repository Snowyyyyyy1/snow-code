import type { MenuAction } from "@react-native-menu/menu";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { OutlineCommand, OutlineRow } from "@t3tools/client-runtime/state/todoOutline";
import type { ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import ReanimatedSwipeable from "react-native-gesture-handler/ReanimatedSwipeable";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { useQuietThreadShell } from "../../state/entities";
import { TodoThreadChip } from "./TodoThreadChip";

const INDENT_PER_LEVEL = 22;
const SWIPE_FAIL_OFFSET_Y: [number, number] = [-12, 12];
const CONVERT_PREFIX = "convert:";

/** Commands the long-press menu offers; the keyboard has the rest. */
export type TodoMenuCommand = Extract<
  OutlineCommand,
  "indent" | "outdent" | "moveUp" | "moveDown" | "delete"
>;

function formatDueOn(dueOn: string, today: string): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(dueOn.slice(0, 4) === today.slice(0, 4) ? {} : { year: "numeric" }),
  }).format(new Date(`${dueOn}T12:00:00`));
}

/** One line of the outline: a circle to check it off, its text, and its progress and due day. */
export function TodoRow(props: {
  readonly row: OutlineRow;
  readonly today: string;
  readonly now: string;
  readonly editing: boolean;
  readonly canEdit: boolean;
  readonly projectLabel: string | null;
  /** Projects in the to-do's environment a thread can start in. */
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
  readonly onStartEditing: () => void;
  /** Return pressed: keep the text and start the next line. */
  readonly onSubmit: (text: string) => void;
  readonly onEndEditing: (text: string) => void;
  readonly onToggleComplete: () => void;
  readonly onToggleCollapsed: () => void;
  readonly onCommand: (command: TodoMenuCommand) => void;
  readonly onConvert: (projectId: ProjectId) => void;
  readonly onOpenThread: () => void;
}) {
  const gt = useGT();
  const { row } = props;
  const { todo } = row;
  const completed = todo.completedAt !== null;
  const overdue = !completed && todo.dueOn !== null && todo.dueOn < props.today;
  const [draft, setDraft] = useState(todo.text);
  const threadShell = useQuietThreadShell(
    todo.threadId === null ? null : scopeThreadRef(row.environmentId, todo.threadId),
  );
  // A draft never sent, or a deleted thread, leaves no shell; converting again relinks.
  const linkedThread = threadShell !== null && threadShell.deletedAt === null ? threadShell : null;
  const ownProject = props.projects.find((project) => project.id === todo.projectId);
  const convertTitle = gt`Turn into a thread`;
  const convertAction: MenuAction | null =
    linkedThread !== null || props.projects.length === 0
      ? null
      : ownProject !== undefined
        ? { id: `${CONVERT_PREFIX}${ownProject.id}`, title: convertTitle, image: "bubble.left" }
        : {
            id: "convert",
            title: convertTitle,
            image: "bubble.left",
            subactions: props.projects.map((project) => ({
              id: `${CONVERT_PREFIX}${project.id}`,
              title: project.title,
            })),
          };
  const actions: MenuAction[] = [
    ...(convertAction === null ? [] : [convertAction]),
    { id: "indent", title: gt`Indent`, image: "increase.indent" },
    { id: "outdent", title: gt`Outdent`, image: "decrease.indent" },
    { id: "moveUp", title: gt`Move up`, image: "arrow.up" },
    { id: "moveDown", title: gt`Move down`, image: "arrow.down" },
    { id: "delete", title: gt`Delete`, image: "trash", attributes: { destructive: true } },
  ];

  const line = (
    <View
      className="min-h-11 flex-row items-center gap-2 border-b border-border-subtle bg-screen pe-4"
      style={{ paddingStart: 12 + row.depth * INDENT_PER_LEVEL }}
    >
      {row.visibleChildCount > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={row.collapsed ? gt`Expand children` : gt`Collapse children`}
          hitSlop={8}
          onPress={props.onToggleCollapsed}
          className="size-5 items-center justify-center"
        >
          <SymbolView
            name={row.collapsed ? "chevron.right" : "chevron.down"}
            size={12}
            tintColorClassName="accent-icon-muted"
          />
        </Pressable>
      ) : (
        <View className="size-5" />
      )}
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: completed, disabled: !props.canEdit }}
        accessibilityLabel={completed ? gt`Reopen to-do` : gt`Complete to-do`}
        disabled={!props.canEdit}
        hitSlop={10}
        onPress={props.onToggleComplete}
      >
        <SymbolView
          name={completed ? "checkmark.circle.fill" : "circle"}
          size={22}
          tintColorClassName={completed ? "accent-primary" : "accent-icon-muted"}
        />
      </Pressable>
      {props.editing ? (
        <AppTextInput
          autoFocus
          value={draft}
          onChangeText={setDraft}
          placeholder={gt`New to-do`}
          returnKeyType="next"
          submitBehavior="submit"
          onSubmitEditing={() => props.onSubmit(draft)}
          onEndEditing={() => props.onEndEditing(draft)}
          className="flex-1 py-2.5 text-base text-foreground"
        />
      ) : (
        <Pressable
          className="flex-1 py-2.5"
          disabled={!props.canEdit}
          accessibilityHint={gt`Edits the to-do`}
          onPress={() => {
            setDraft(todo.text);
            props.onStartEditing();
          }}
        >
          <Text
            className={cn(
              "text-base",
              completed ? "text-foreground-muted line-through" : "text-foreground",
              todo.text === "" && "text-foreground-muted",
            )}
          >
            {todo.text === "" ? gt`New to-do` : todo.text}
          </Text>
        </Pressable>
      )}
      <View className="flex-row items-center gap-1.5">
        {row.childCount > 0 ? (
          <Text className="text-xs tabular-nums text-foreground-muted">
            {row.completedChildCount}/{row.childCount}
          </Text>
        ) : null}
        {todo.dueOn !== null ? (
          <Text
            className={cn(
              "rounded px-1 text-xs tabular-nums",
              overdue ? "bg-danger/10 text-danger-foreground" : "bg-subtle text-foreground-muted",
            )}
          >
            {overdue
              ? gt`${{ date: formatDueOn(todo.dueOn, props.today) }} · overdue`
              : formatDueOn(todo.dueOn, props.today)}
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
        if (direction === "left") props.onCommand("delete");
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
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event.startsWith(CONVERT_PREFIX)) {
            const projectId = nativeEvent.event.slice(CONVERT_PREFIX.length);
            const project = props.projects.find((candidate) => candidate.id === projectId);
            if (project !== undefined) props.onConvert(project.id);
            return;
          }
          const command = actions.find((action) => action.id === nativeEvent.event)?.id;
          if (
            command === "indent" ||
            command === "outdent" ||
            command === "moveUp" ||
            command === "moveDown" ||
            command === "delete"
          ) {
            props.onCommand(command);
          }
        }}
      >
        {line}
      </Menu>
    </ReanimatedSwipeable>
  );
}
