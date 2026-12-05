import type { IsoDate } from "@t3tools/contracts";
import { DatePicker, Host } from "@expo/ui/swift-ui";
import { datePickerStyle, labelsHidden } from "@expo/ui/swift-ui/modifiers";
import { useGT } from "gt-react-native";

const localDay = (date: Date): IsoDate =>
  `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** The calendar button that jumps the Today stream to another day. */
export function TodoDayPicker(props: {
  readonly day: IsoDate;
  readonly onPick: (day: IsoDate) => void;
}) {
  const gt = useGT();
  return (
    <Host matchContents>
      <DatePicker
        title={gt`Go to day`}
        selection={new Date(`${props.day}T12:00:00`)}
        displayedComponents={["date"]}
        onDateChange={(date) => props.onPick(localDay(date))}
        modifiers={[datePickerStyle("compact"), labelsHidden()]}
      />
    </Host>
  );
}
