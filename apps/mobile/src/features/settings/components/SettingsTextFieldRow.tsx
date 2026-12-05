import { TextInput as RNTextInput, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";

/** A labeled text input inside a settings section. */
export function SettingsTextFieldRow(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly multiline?: boolean;
  readonly maxLength?: number;
  readonly disabled?: boolean;
  readonly borderTop?: boolean;
}) {
  return (
    <View className={cn("gap-2 px-4 py-3", props.borderTop && "border-t border-border-subtle")}>
      <Text className="text-sm text-foreground-muted">{props.label}</Text>
      <RNTextInput
        accessibilityLabel={props.label}
        value={props.value}
        readOnly={props.disabled}
        onChangeText={props.onChange}
        placeholder={props.placeholder}
        multiline={props.multiline}
        maxLength={props.maxLength}
        textAlignVertical={props.multiline ? "top" : "center"}
        placeholderTextColorClassName="accent-foreground-muted"
        className={cn(
          "font-sans text-base text-foreground",
          props.multiline ? "min-h-32" : "min-h-8",
        )}
      />
    </View>
  );
}
