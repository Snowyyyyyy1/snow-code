import type { IsoDate } from "@t3tools/contracts";
import { DateTimePicker, Host } from "@expo/ui/jetpack-compose";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Modal, Pressable, View } from "react-native";

import { IconButton } from "../../components/ui/IconButton";

/** The calendar button that jumps the Today stream to another day. */
export function TodoDayPicker(props: {
  readonly day: IsoDate;
  readonly onPick: (day: IsoDate) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton
        icon="calendar"
        accessibilityLabel={gt`Go to day`}
        onPress={() => setOpen(true)}
      />
      <Modal transparent visible={open} animationType="fade" onRequestClose={() => setOpen(false)}>
        <Pressable
          className="flex-1 justify-center bg-black/40 px-4"
          onPress={() => setOpen(false)}
        >
          <View className="rounded-3xl bg-screen p-2">
            <Host matchContents>
              {/* Compose's date picker works in UTC midnights. */}
              <DateTimePicker
                initialDate={`${props.day}T00:00:00.000Z`}
                displayedComponents="date"
                showVariantToggle={false}
                onDateSelected={(date) => {
                  if (date === null) return;
                  props.onPick(date.toISOString().slice(0, 10));
                  setOpen(false);
                }}
              />
            </Host>
          </View>
        </Pressable>
      </Modal>
    </>
  );
}
