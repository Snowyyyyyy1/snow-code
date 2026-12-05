import type { IsoDate } from "@t3tools/contracts";
import { DatePicker, Host } from "@expo/ui/swift-ui";
import { datePickerStyle } from "@expo/ui/swift-ui/modifiers";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Modal, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";

const localDay = (date: Date): IsoDate =>
  `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** The calendar button that jumps the Today stream to another day. */
export function TodoDayPicker(props: {
  readonly day: IsoDate;
  readonly onPick: (day: IsoDate) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      {/* SwiftUI's compact DatePicker and IconButton's size-12 (42pt at this app's rem) both fall under 44pt. */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Go to day`}
        onPress={() => setOpen(true)}
        className="size-[48px] items-center justify-center"
      >
        <SymbolView name="calendar" size={24} tintColorClassName="accent-foreground" />
      </Pressable>
      <Modal transparent visible={open} animationType="fade" onRequestClose={() => setOpen(false)}>
        <Pressable
          className="flex-1 justify-center bg-black/40 px-4"
          onPress={() => setOpen(false)}
        >
          <View className="rounded-3xl bg-screen p-2">
            <Host matchContents={{ vertical: true }}>
              <DatePicker
                title={gt`Go to day`}
                selection={new Date(`${props.day}T12:00:00`)}
                displayedComponents={["date"]}
                onDateChange={(date) => {
                  props.onPick(localDay(date));
                  setOpen(false);
                }}
                modifiers={[datePickerStyle("graphical")]}
              />
            </Host>
          </View>
        </Pressable>
      </Modal>
    </>
  );
}
