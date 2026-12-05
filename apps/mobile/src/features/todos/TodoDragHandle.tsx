import type { OutlineCommand } from "@t3tools/client-runtime/state/todoOutline";
import { useGT } from "gt-react-native";
import { useEffectEvent, useState } from "react";
import { View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";

import { SymbolView } from "../../components/ui/AppSymbol";

/** The commands a screen reader can run on a line from its handle, as accessibility actions. */
const STEP_COMMANDS = [
  "moveUp",
  "moveDown",
  "indent",
  "outdent",
] as const satisfies ReadonlyArray<OutlineCommand>;
type StepCommand = (typeof STEP_COMMANDS)[number];

/**
 * A line's drag handle, at the end of the line outside its swipe and menu. Vertical movement picks
 * the slot; horizontal movement sets the depth. The accessibility actions run the keyboard bar's
 * commands, so a drag is never the only way to reorder.
 */
export function TodoDragHandle(props: {
  readonly title: string;
  readonly onStart: () => void;
  readonly onMove: (translationX: number, translationY: number) => void;
  readonly onEnd: (translationX: number, translationY: number, cancelled: boolean) => void;
  readonly onStep: (command: StepCommand) => void;
}) {
  const gt = useGT();
  const onStart = useEffectEvent(() => props.onStart());
  const onMove = useEffectEvent((translationX: number, translationY: number) =>
    props.onMove(translationX, translationY),
  );
  const onEnd = useEffectEvent((translationX: number, translationY: number, cancelled: boolean) =>
    props.onEnd(translationX, translationY, cancelled),
  );
  // The worklets plugin copies the values these callbacks close over when the gesture is built,
  // so the drop reads its translation from the final event rather than a tracked variable.
  const [gesture] = useState(() =>
    Gesture.Pan()
      .minDistance(0)
      .shouldCancelWhenOutside(false)
      .runOnJS(true)
      .onStart(() => onStart())
      .onUpdate((event) => onMove(event.translationX, event.translationY))
      .onFinalize((event, success) => onEnd(event.translationX, event.translationY, !success)),
  );
  const labels: Record<StepCommand, string> = {
    moveUp: gt`Move up`,
    moveDown: gt`Move down`,
    indent: gt`Indent`,
    outdent: gt`Outdent`,
  };
  return (
    <GestureDetector gesture={gesture}>
      <View
        collapsable={false}
        accessible
        accessibilityLabel={gt`Reorder ${{ item: props.title }}`}
        accessibilityActions={STEP_COMMANDS.map((name) => ({ name, label: labels[name] }))}
        onAccessibilityAction={({ nativeEvent }) => {
          const step = STEP_COMMANDS.find((name) => name === nativeEvent.actionName);
          if (step !== undefined) props.onStep(step);
        }}
        style={{ width: 40, alignSelf: "stretch", alignItems: "center", justifyContent: "center" }}
      >
        <SymbolView
          name="line.3.horizontal"
          size={16}
          tintColorClassName="accent-foreground-muted"
        />
      </View>
    </GestureDetector>
  );
}
