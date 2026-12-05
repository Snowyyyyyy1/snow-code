import type { OutlineBatchCommand } from "@t3tools/client-runtime/state/todoOutlineEdit";
import { useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

function BarButton(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "h-12 min-w-12 items-center justify-center px-2",
        props.disabled && "opacity-35",
      )}
    >
      <SymbolView
        name={props.icon}
        size={20}
        tintColorClassName={props.danger ? "accent-danger-foreground" : "accent-icon"}
      />
    </Pressable>
  );
}

/** The bar while lines are selected: each button runs one command on the whole block. */
export function TodoSelectionBar(props: {
  readonly count: number;
  readonly bottom: number;
  readonly showMoveToToday: boolean;
  readonly onBatch: (command: OutlineBatchCommand) => void;
  readonly onMoveToToday: () => void;
  readonly onCopy: () => void;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const empty = props.count === 0;
  return (
    <View
      className="absolute inset-x-3 z-50 overflow-hidden rounded-2xl border border-border-subtle bg-screen"
      style={{ bottom: props.bottom }}
    >
      <View className="flex-row items-center justify-between px-4 pt-2">
        <Text className="text-sm tabular-nums text-foreground-muted">
          {gt`${{ count: props.count }} selected`}
        </Text>
        <Pressable accessibilityRole="button" hitSlop={10} onPress={props.onDone}>
          <Text className="text-sm font-semibold text-primary-text">{gt`Done`}</Text>
        </Pressable>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        {props.showMoveToToday ? (
          <BarButton
            icon="calendar"
            label={gt`Move to today`}
            disabled={empty}
            onPress={props.onMoveToToday}
          />
        ) : null}
        <BarButton
          icon="checkmark.square"
          label={gt`Make it a to-do, check it off, or make it a note`}
          disabled={empty}
          onPress={() => props.onBatch("cycleTodo")}
        />
        <BarButton
          icon="increase.indent"
          label={gt`Indent`}
          disabled={empty}
          onPress={() => props.onBatch("indent")}
        />
        <BarButton
          icon="decrease.indent"
          label={gt`Outdent`}
          disabled={empty}
          onPress={() => props.onBatch("outdent")}
        />
        <BarButton
          icon="arrow.up"
          label={gt`Move up`}
          disabled={empty}
          onPress={() => props.onBatch("moveUp")}
        />
        <BarButton
          icon="arrow.down"
          label={gt`Move down`}
          disabled={empty}
          onPress={() => props.onBatch("moveDown")}
        />
        <BarButton icon="doc.on.doc" label={gt`Copy`} disabled={empty} onPress={props.onCopy} />
        <BarButton
          icon="trash"
          label={gt`Delete`}
          danger
          disabled={empty}
          onPress={() => props.onBatch("delete")}
        />
      </ScrollView>
    </View>
  );
}
