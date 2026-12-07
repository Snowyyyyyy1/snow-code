import { stripTodoInlineMentions } from "@t3tools/client-runtime/state/todoMention";
import type { OutlineCommand, OutlineRow } from "@t3tools/client-runtime/state/todoOutline";
import type { ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { KeyboardController, KeyboardStickyView } from "react-native-keyboard-controller";

import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import {
  runTodoMenuAction,
  type TodoMenuHandlers,
  useLinkedThread,
  useTodoMenuActions,
} from "./TodoRow";

function ToolbarIcon(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn("h-11 flex-1 items-center justify-center", props.disabled && "opacity-35")}
    >
      <SymbolView name={props.icon} size={20} tintColorClassName="accent-icon" />
    </Pressable>
  );
}

/**
 * The bar above the keyboard while a line is edited. Each button is a desktop shortcut, so the
 * phone runs the same outline commands as the keyboard on the web.
 */
export function TodoKeyboardToolbar(
  props: {
    readonly row: OutlineRow;
    readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
    readonly onCommand: (command: OutlineCommand) => void;
    readonly canRedo: boolean;
    readonly onHistory: (mode: "undo" | "redo") => void;
  } & TodoMenuHandlers,
) {
  const gt = useGT();
  const actions = useTodoMenuActions(
    props.row,
    props.projects,
    useLinkedThread(props.row) !== null,
  );
  return (
    <KeyboardStickyView
      style={{ position: "absolute", bottom: 0, left: 0, right: 0 }}
      offset={{ closed: 0, opened: 0 }}
    >
      <View className="flex-row items-center border-t border-border-subtle bg-screen px-1">
        <ToolbarIcon
          icon="increase.indent"
          label={gt`Indent`}
          onPress={() => props.onCommand("indent")}
        />
        <ToolbarIcon
          icon="decrease.indent"
          label={gt`Outdent`}
          onPress={() => props.onCommand("outdent")}
        />
        <ToolbarIcon
          icon="checkmark.square"
          label={gt`Make it a to-do, check it off, or make it a note`}
          onPress={() => props.onCommand("cycleTodo")}
        />
        <ToolbarIcon
          icon="arrow.up"
          label={gt`Move up`}
          onPress={() => props.onCommand("moveUp")}
        />
        <ToolbarIcon
          icon="arrow.down"
          label={gt`Move down`}
          onPress={() => props.onCommand("moveDown")}
        />
        <ToolbarIcon
          icon="arrow.uturn.backward"
          label={gt`Undo`}
          onPress={() => props.onHistory("undo")}
        />
        <ToolbarIcon
          icon="arrow.uturn.forward"
          label={gt`Redo`}
          disabled={!props.canRedo}
          onPress={() => props.onHistory("redo")}
        />
        <Menu
          title={stripTodoInlineMentions(props.row.todo.text)}
          actions={actions}
          onPressAction={({ nativeEvent }) =>
            runTodoMenuAction(nativeEvent.event, props.projects, props)
          }
          style={{ flex: 1 }}
        >
          <View
            accessibilityRole="button"
            accessibilityLabel={gt`More actions`}
            className="h-11 items-center justify-center"
          >
            <SymbolView name="ellipsis.circle" size={20} tintColorClassName="accent-icon" />
          </View>
        </Menu>
        <ToolbarIcon
          icon="keyboard.chevron.compact.down"
          label={gt`Dismiss keyboard`}
          onPress={() => void KeyboardController.dismiss()}
        />
      </View>
    </KeyboardStickyView>
  );
}
