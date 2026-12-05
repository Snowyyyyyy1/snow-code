import type { Bot, EnvironmentId } from "@t3tools/contracts";
import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_THREAD_BOT_SIZE,
  MIN_THREAD_BOT_SIZE,
} from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import type { CSSProperties } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { BotAvatar } from "../bots/BotAvatar";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** How big a thread's bot stands on the composer and in its working row, on this device. */
export function BotSizeSection({
  environmentId,
  bots,
}: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<Bot>;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const size = useClientSettings((settings) => settings.threadBotSize);
  // A moving character shows best what the size changes.
  const shown =
    bots.find((bot) => bot.primary) ??
    bots.find((bot) => bot.avatar.kind === "character") ??
    bots[0];
  const ratio = (size - MIN_THREAD_BOT_SIZE) / (MAX_THREAD_BOT_SIZE - MIN_THREAD_BOT_SIZE);
  const sliderStyle = {
    "--settings-slider-progress": `${ratio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
  } as CSSProperties;
  return (
    <SettingsSection title={gt`On this device`}>
      <SettingsRow
        {...setting("bot-size")}
        devicePreference
        description={gt`How big a thread's bot stands on the composer and in its working row.`}
        resetAction={
          size !== DEFAULT_UNIFIED_SETTINGS.threadBotSize ? (
            <SettingResetButton
              ariaLabel={gt`Reset bot size to default`}
              onClick={() =>
                void updateClientSettings({ threadBotSize: DEFAULT_UNIFIED_SETTINGS.threadBotSize })
              }
            />
          ) : null
        }
        control={
          <div className="flex w-full items-center gap-3 sm:w-52">
            <output
              className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
              htmlFor="thread-bot-size"
            >
              {size}px
            </output>
            <input
              aria-label={gt`Bot size`}
              className="settings-slider min-w-0 flex-1"
              id="thread-bot-size"
              max={MAX_THREAD_BOT_SIZE}
              min={MIN_THREAD_BOT_SIZE}
              onChange={(event) => {
                const threadBotSize = Number(event.currentTarget.value);
                if (
                  Number.isInteger(threadBotSize) &&
                  threadBotSize >= MIN_THREAD_BOT_SIZE &&
                  threadBotSize <= MAX_THREAD_BOT_SIZE
                ) {
                  void updateClientSettings({ threadBotSize });
                }
              }}
              step={1}
              style={sliderStyle}
              type="range"
              value={size}
            />
          </div>
        }
      >
        {shown === undefined ? null : (
          // Held at the largest size so dragging the slider never moves the page under it.
          <div
            data-testid="bot-size-preview"
            className="mt-3 flex items-end"
            style={{ height: MAX_THREAD_BOT_SIZE }}
          >
            <BotAvatar
              avatar={shown.avatar}
              displayName={shown.displayName}
              source={{ environmentId, botId: shown.id }}
              size={size}
            />
          </div>
        )}
      </SettingsRow>
    </SettingsSection>
  );
}
