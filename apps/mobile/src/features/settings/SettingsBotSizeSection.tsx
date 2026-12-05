import { useAtomValue } from "@effect/atom-react";
import { MAX_THREAD_BOT_SIZE, MIN_THREAD_BOT_SIZE } from "@t3tools/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { SliderRow } from "../../components/ui/SliderRow";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAllEnvironmentBots } from "../../state/bots";
import { BotAvatar } from "../bots/BotAvatar";
import { useThreadBotSize } from "../bots/threadBotSize";
import { AppearancePreviewSeparator } from "./appearance/components/AppearancePreviews";
import { SettingsSection } from "./components/SettingsSection";

/** How big a thread's bot stands on the composer and in its working row, on this device. */
export function SettingsBotSizeSection() {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const size = useThreadBotSize();
  const bots = useAllEnvironmentBots();
  const shown =
    bots.find(({ bot }) => bot.primary) ??
    bots.find(({ bot }) => bot.avatar.kind === "character") ??
    bots[0];
  return (
    <SettingsSection
      title={gt`On this device`}
      footer={gt`How big a thread's bot stands on the composer and in its working row.`}
    >
      {shown === undefined ? null : (
        <>
          <View className="justify-end p-4" style={{ height: MAX_THREAD_BOT_SIZE + 16 }}>
            <BotAvatar
              avatar={shown.bot.avatar}
              displayName={shown.bot.displayName}
              environmentId={shown.environmentId}
              botId={shown.bot.id}
              size={size}
            />
          </View>
          <AppearancePreviewSeparator />
        </>
      )}
      <SliderRow
        disabled={!AsyncResult.isSuccess(preferences)}
        icon="person.crop.circle"
        label={gt`Bot size`}
        max={MAX_THREAD_BOT_SIZE}
        min={MIN_THREAD_BOT_SIZE}
        onChange={(threadBotSize) => {
          void savePreferences({ threadBotSize });
        }}
        step={1}
        value={size}
        valueLabel={gt`${{ size }} pt`}
      />
    </SettingsSection>
  );
}
