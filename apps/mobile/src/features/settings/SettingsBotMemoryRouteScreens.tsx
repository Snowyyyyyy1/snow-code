import { useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import {
  type BotMemoryDraft,
  botMemoryEntryFromDraft,
  botMemoryMaintenance,
  botMemoryToDraft,
  emptyBotMemoryDraft,
} from "@t3tools/client-runtime/bots";
import {
  AuthOrchestrationOperateScope,
  BOT_MEMORY_TYPES,
  type BotId,
  type BotMemoryEntry,
  type BotMemoryType,
  type EnvironmentId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentBots } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsTextFieldRow } from "./components/SettingsTextFieldRow";
import { failureMessage } from "./botCommandFailure";

type MemoryRouteParams = { readonly environmentId: EnvironmentId; readonly botId: BotId };
type MemoryEntryRouteParams = MemoryRouteParams & {
  readonly type?: BotMemoryType;
  readonly slug?: string;
};
type MemoryRoutes = { SettingsBotMemoryEntry: MemoryEntryRouteParams };

const MEMORY_TYPE_LABELS: Record<BotMemoryType, string | Msg> = {
  user: msg({ context: "bot memory type: facts about the user" })`User`,
  feedback: msg({ context: "bot memory type: corrections and preferences" })`Feedback`,
  project: msg({ context: "bot memory type" })`Project`,
  reference: msg({ context: "bot memory type: pointers to outside resources" })`Reference`,
};

function useBotMemories(params: MemoryRouteParams) {
  return useEnvironmentQuery(
    serverEnvironment.botMemories({
      environmentId: params.environmentId,
      input: { botId: params.botId },
    }),
  );
}

export function SettingsBotMemoryRouteScreen({ route }: StaticScreenProps<MemoryRouteParams>) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<NativeStackNavigationProp<MemoryRoutes>>();
  const { environmentId, botId } = route.params;
  const bot = useEnvironmentBots(environmentId)?.find((candidate) => candidate.id === botId);
  const memories = useBotMemories(route.params);
  const canWrite = useAtomValue(serverEnvironment.writeBotMemory.permissionAtom(environmentId));
  const entries = memories.data?.entries ?? null;
  return (
    <SettingsScreen
      title={
        bot
          ? gt({ context: "a bot's saved facts, not RAM" })`Memory · ${{ name: bot.displayName }}`
          : gt({ context: "a bot's saved facts, not RAM" })`Memory`
      }
      actions={[
        {
          accessibilityLabel: gt`Add memory`,
          icon: "plus",
          disabled: !canWrite,
          onPress: () => navigation.navigate("SettingsBotMemoryEntry", { environmentId, botId }),
        },
      ]}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {memories.error ? (
          <Text className="px-2 text-base text-danger-foreground">{memories.error}</Text>
        ) : entries === null ? (
          <Text className="px-2 text-base text-foreground-muted">{gt`Loading memory…`}</Text>
        ) : entries.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`No memories yet. The bot saves them as it learns, or you can add one.`}
          </Text>
        ) : (
          BOT_MEMORY_TYPES.map((type) => {
            const ofType = entries.filter((entry) => entry.type === type);
            if (ofType.length === 0) return null;
            return (
              <SettingsSection key={type} title={m(MEMORY_TYPE_LABELS[type])}>
                {ofType.map((entry) => (
                  <ListRow
                    key={entry.slug}
                    label={entry.name}
                    description={entry.description}
                    meta={
                      entry.updatedAt === undefined ? undefined : (
                        <Text textRole="footnote" className="text-foreground-tertiary">
                          <T context="when a bot memory was last saved; the time is compact, such as 3d">
                            Updated{" "}
                            <Var>
                              <RelativeTime timestamp={entry.updatedAt} />
                            </Var>{" "}
                            ago
                          </T>
                        </Text>
                      )
                    }
                    onPress={() =>
                      navigation.navigate("SettingsBotMemoryEntry", {
                        environmentId,
                        botId,
                        type: entry.type,
                        slug: entry.slug,
                      })
                    }
                  />
                ))}
              </SettingsSection>
            );
          })
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

export function SettingsBotMemoryEntryRouteScreen({
  route,
}: StaticScreenProps<MemoryEntryRouteParams>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const memories = useBotMemories(route.params);
  const { type, slug } = route.params;
  const entries = memories.data?.entries ?? null;
  const entry =
    type === undefined || slug === undefined
      ? null
      : (entries?.find((candidate) => candidate.type === type && candidate.slug === slug) ?? null);
  const waiting = type !== undefined && entries === null;
  return (
    <SettingsScreen title={entry ? entry.name : gt`New memory`} guardBack={false}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {memories.error ? (
          <Text className="px-2 text-base text-danger-foreground">{memories.error}</Text>
        ) : waiting ? (
          <Text className="px-2 text-base text-foreground-muted">{gt`Loading memory…`}</Text>
        ) : type !== undefined && entry === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`This memory no longer exists.`}
          </Text>
        ) : (
          <MemoryForm
            key={entry ? `${entry.type}/${entry.slug}` : "new"}
            params={route.params}
            entry={entry}
            entries={entries ?? []}
            onSaved={memories.refresh}
          />
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function MemoryForm(props: {
  readonly params: MemoryRouteParams;
  readonly entry: BotMemoryEntry | null;
  readonly entries: ReadonlyArray<BotMemoryEntry>;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId, botId } = props.params;
  const canWrite = useAtomValue(serverEnvironment.writeBotMemory.permissionAtom(environmentId));
  const write = useAtomCommand(serverEnvironment.writeBotMemory, { reportFailure: false });
  const remove = useAtomCommand(serverEnvironment.deleteBotMemory, { reportFailure: false });
  const [initial] = useState<BotMemoryDraft>(() =>
    props.entry ? botMemoryToDraft(props.entry) : emptyBotMemoryDraft(),
  );
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const closing = useRef(false);
  const hasChanges = JSON.stringify(draft) !== JSON.stringify(initial);
  usePreventRemove(hasChanges || saving, ({ data }) => {
    if (closing.current) {
      navigation.dispatch(data.action);
      return;
    }
    if (saving) return;
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () => navigation.dispatch(data.action),
      },
    ]);
  });
  const close = () => {
    closing.current = true;
    props.onSaved();
    if (navigation.isFocused()) navigation.goBack();
  };
  const disabled = saving || !canWrite;

  const save = async () => {
    if (saving || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const entry = botMemoryEntryFromDraft(draft, props.entries);
    if (entry === null) {
      Dialog.alert(
        gt`Memory is incomplete`,
        gt`Add a one-line name and description. The body holds up to 4,000 characters.`,
      );
      return;
    }
    setSaving(true);
    const result = await write({ environmentId, input: { botId, entry } });
    // A type change wrote the entry under a new key; the old one goes after it lands.
    const moved = result._tag === "Success" && draft.key !== null && draft.key.type !== entry.type;
    const cleanup =
      moved && draft.key !== null
        ? await remove({ environmentId, input: { botId, ...draft.key } })
        : null;
    setSaving(false);
    const failed =
      result._tag === "Failure" ? result : cleanup?._tag === "Failure" ? cleanup : null;
    if (failed !== null) {
      const error = failureMessage(failed);
      if (error !== null) Dialog.alert(gt`Could not save memory`, error);
      props.onSaved();
      return;
    }
    close();
  };

  const confirmDelete = (entry: BotMemoryEntry) =>
    Dialog.alert(gt`Delete the memory "${{ name: entry.name }}"?`, gt`This cannot be undone.`, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: gt({ context: "verb, delete the memory" })`Delete`,
        style: "destructive",
        onPress: () => {
          setSaving(true);
          void remove({
            environmentId,
            input: { botId, type: entry.type, slug: entry.slug },
          }).then((result) => {
            setSaving(false);
            const error = failureMessage(result);
            if (error !== null) Dialog.alert(gt`Could not delete memory`, error);
            if (result._tag === "Success") close();
          });
        },
      },
    ]);

  return (
    <View className="gap-5">
      <View className="gap-5" pointerEvents={saving ? "none" : "auto"}>
        <SettingsSection
          footer={gt`One line each. The description is the entry's line in the memory index.`}
        >
          <SettingsTextFieldRow
            label={gt`Name`}
            value={draft.name}
            maxLength={100}
            disabled={disabled}
            onChange={(name) => setDraft((current) => ({ ...current, name }))}
          />
          <Menu
            actions={BOT_MEMORY_TYPES.map((type) => ({
              id: type,
              title: m(MEMORY_TYPE_LABELS[type]),
              state: type === draft.type ? ("on" as const) : undefined,
            }))}
            onPressAction={({ nativeEvent }) => {
              const type = BOT_MEMORY_TYPES.find((candidate) => candidate === nativeEvent.event);
              if (type && !disabled) setDraft((current) => ({ ...current, type }));
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Type, ${{ value: m(MEMORY_TYPE_LABELS[draft.type]) }}`}
              disabled={disabled}
              className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
            >
              <Text textRole="body" className="text-foreground">
                {gt({ context: "kind of a bot memory" })`Type`}
              </Text>
              <Text textRole="footnote" className="min-w-0 flex-1 text-right text-foreground-muted">
                {m(MEMORY_TYPE_LABELS[draft.type])}
              </Text>
              <SymbolView
                name="chevron.down"
                size={14}
                tintColorClassName="accent-chevron"
                type="monochrome"
              />
            </Pressable>
          </Menu>
          <SettingsTextFieldRow
            label={gt`Description`}
            value={draft.description}
            maxLength={200}
            disabled={disabled}
            borderTop
            onChange={(description) => setDraft((current) => ({ ...current, description }))}
          />
        </SettingsSection>
        <SettingsSection title={gt({ context: "the text of a bot memory" })`Body`}>
          <SettingsTextFieldRow
            label={gt({ context: "the text of a bot memory" })`Body`}
            value={draft.body}
            maxLength={4_000}
            multiline
            disabled={disabled}
            onChange={(body) => setDraft((current) => ({ ...current, body }))}
          />
        </SettingsSection>
      </View>
      <Button
        tone="primary"
        fullWidth
        loading={saving}
        disabled={!canWrite}
        onPress={() => void save()}
        label={saving ? gt`Saving…` : gt`Save memory`}
      />
      {props.entry ? (
        <Button
          tone="danger"
          fullWidth
          disabled={disabled}
          onPress={() => props.entry && confirmDelete(props.entry)}
          label={gt`Delete memory`}
        />
      ) : null}
    </View>
  );
}

/**
 * The bot page's memory section: the way into its memories, and the switch for the two system
 * tasks that review its chats and tidy its memories.
 */
export function BotMemorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly onOpenMemory: () => void;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const canToggle = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(environmentId),
  );
  const canRun = useAtomValue(serverEnvironment.runScheduledTaskNow.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    reportFailure: false,
  });
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, { reportFailure: false });
  const [toggling, setToggling] = useState(false);
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);
  const maintenance = botMemoryMaintenance(tasks.data?.tasks ?? [], props.botId);

  const toggle = async (enabled: boolean) => {
    if (!canToggle) return;
    setToggling(true);
    for (const task of maintenance.tasks) {
      if (task.blockedByPolicy !== undefined || task.enabled === enabled) continue;
      const error = failureMessage(
        await setEnabled({ environmentId, input: { id: task.id, enabled } }),
      );
      if (error !== null) Dialog.alert(gt`Could not update memory maintenance`, error);
    }
    setToggling(false);
  };
  const run = async (task: ScheduledTask) => {
    setRunningTaskId(task.id);
    const error = failureMessage(await runNow({ environmentId, input: { id: task.id } }));
    setRunningTaskId(null);
    if (error !== null) Dialog.alert(gt`Could not start memory maintenance`, error);
  };
  const runRow = (task: ScheduledTask | null, label: string) =>
    task === null ? null : (
      <View className="border-t border-border-subtle">
        <ListActionRow
          icon="play"
          label={label}
          disabled={!canRun || task.blockedByPolicy !== undefined}
          loading={runningTaskId === task.id}
          onPress={() => void run(task)}
        />
      </View>
    );

  return (
    <SettingsSection
      title={gt({ context: "a bot's saved facts, not RAM" })`Memory`}
      footer={gt`Facts the bot saved, which you can read, change and delete.`}
    >
      <ListRow icon="brain" label={gt`Open memory`} onPress={props.onOpenMemory} />
      {maintenance.tasks.length > 0 ? (
        <>
          <View className="border-t border-border-subtle">
            <ListToggleRow
              icon="clock"
              label={gt`Auto-organize memories`}
              description={gt`Reviews new chats hourly and tidies memories weekly.`}
              value={maintenance.enabled}
              disabled={!canToggle || toggling || maintenance.blocked}
              onValueChange={(enabled) => void toggle(enabled)}
            />
          </View>
          {runRow(maintenance.review, gt`Review now`)}
          {runRow(maintenance.tidy, gt`Tidy now`)}
        </>
      ) : null}
    </SettingsSection>
  );
}
