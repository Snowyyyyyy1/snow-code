import { useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import {
  BOT_AVATAR_COLORS,
  DEFAULT_BOT_AVATAR,
  type BotDraft,
  botCreateFromDraft,
  botDraftsEqual,
  botToDraft,
  botUpdateFromDraft,
  emptyBotDraft,
  modelChainDraftEntry,
  moveModelChainEntry,
} from "@t3tools/client-runtime/bots";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_RUNTIME_MODE,
  type Bot,
  type BotId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, TextInput as RNTextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { buildModelOptions, groupByProvider, type ModelOption } from "../../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentBots } from "../../state/bots";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotAvatar } from "../bots/BotAvatar";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsTextFieldRow } from "./components/SettingsTextFieldRow";
import { useScheduledTaskEditor } from "./scheduled-task-editor";
import { editDraft } from "./scheduledTaskDraft";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

type BotRoutes = {
  SettingsBotEdit: undefined;
  SettingsBotModel: { readonly index: number };
  SettingsBotMemory: { readonly environmentId: EnvironmentId; readonly botId: BotId };
  SettingsScheduledTasks: undefined;
  SettingsScheduledTaskEdit: undefined;
};

type BotEditor = {
  readonly environmentId: EnvironmentId;
  /** The bot as it was opened, or null while creating one. */
  readonly bot: Bot | null;
  readonly initial: BotDraft;
  readonly draft: BotDraft;
};

// The draft lives in an atom so it survives while the model picker route is on top.
const botEditorAtom = Atom.make<BotEditor | null>(null).pipe(Atom.keepAlive);

function openBotEditor(environmentId: EnvironmentId, bot: Bot | null) {
  const draft = bot ? botToDraft(bot) : emptyBotDraft();
  appAtomRegistry.set(botEditorAtom, { environmentId, bot, initial: draft, draft });
}

function updateBotDraft(update: (draft: BotDraft) => BotDraft) {
  const editor = appAtomRegistry.get(botEditorAtom);
  if (editor) appAtomRegistry.set(botEditorAtom, { ...editor, draft: update(editor.draft) });
}

export function failureMessage(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : String(error);
}

export function SettingsBotsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const environmentMenu = useSettingsEnvironmentMenu();
  return (
    <SettingsScreen title={gt`Bots`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length > 0 ? (
          selectedTargets.map((environment) => (
            <EnvironmentBots key={environment.environmentId} environment={environment} />
          ))
        ) : (
          <Text className="px-2 text-base text-foreground-muted">
            {availableTargets.length === 0
              ? gt`Connect an environment to manage its bots.`
              : gt`No environments match these filters. Change the filter above.`}
          </Text>
        )}
        <Text className="px-2 text-sm text-foreground-muted">
          {gt`A bot has its own name, persona and memory. It works in a main thread, and you can pick it in any thread.`}
        </Text>
      </ScrollView>
    </SettingsScreen>
  );
}

function EnvironmentBots({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const navigation = useNavigation<NativeStackNavigationProp<BotRoutes>>();
  const environmentId = environment.environmentId;
  const query = useEnvironmentQuery(serverEnvironment.botsLive({ environmentId, input: {} }));
  const bots = useEnvironmentBots(environmentId);
  const canWrite = useAtomValue(serverEnvironment.createBot.permissionAtom(environmentId));
  const open = (bot: Bot | null) => {
    openBotEditor(environmentId, bot);
    navigation.navigate("SettingsBotEdit");
  };
  return (
    <SettingsSection title={environment.label}>
      {query.error ? (
        <Text className="p-4 text-base text-danger-foreground">{query.error}</Text>
      ) : bots === null ? (
        <Text className="p-4 text-base text-foreground-muted">{gt`Loading bots…`}</Text>
      ) : (
        bots.map((bot) => (
          <ListRow
            key={bot.id}
            leading={<BotAvatar avatar={bot.avatar} displayName={bot.displayName} size={28} />}
            label={bot.primary ? gt`${{ name: bot.displayName }} · Primary` : bot.displayName}
            description={bot.persona.trim().split("\n")[0] || gt`No persona yet.`}
            onPress={() => open(bot)}
          />
        ))
      )}
      <ListActionRow
        icon="plus"
        label={gt`New bot`}
        disabled={!canWrite || bots === null}
        onPress={() => open(null)}
      />
    </SettingsSection>
  );
}

export function SettingsBotEditRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation<NativeStackNavigationProp<BotRoutes>>();
  const insets = useSafeAreaInsets();
  const editor = useAtomValue(botEditorAtom);
  const [saving, setSaving] = useState(false);
  // Set once a save or delete lands, so the removal guard lets the editor close.
  const closing = useRef(false);
  const hasChanges = editor !== null && !botDraftsEqual(editor.initial, editor.draft);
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
  const title = editor?.bot ? editor.bot.displayName : gt`New bot`;
  return (
    <SettingsScreen title={title} guardBack={hasChanges || saving}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {editor ? (
          <BotForm
            editor={editor}
            saving={saving}
            setSaving={setSaving}
            onDone={() => {
              closing.current = true;
              if (navigation.isFocused()) navigation.goBack();
            }}
          />
        ) : (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`Open a bot from Settings first.`}
          </Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function BotForm({
  editor,
  saving,
  setSaving,
  onDone,
}: {
  readonly editor: BotEditor;
  readonly saving: boolean;
  readonly setSaving: (saving: boolean) => void;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation<NativeStackNavigationProp<BotRoutes>>();
  const { environmentId, bot, draft } = editor;
  const canWrite = useAtomValue(serverEnvironment.updateBot.permissionAtom(environmentId));
  const create = useAtomCommand(serverEnvironment.createBot, { reportFailure: false });
  const update = useAtomCommand(serverEnvironment.updateBot, { reportFailure: false });
  const remove = useAtomCommand(serverEnvironment.deleteBot, { reportFailure: false });
  const disabled = saving || !canWrite;
  const setDraft = (patch: Partial<BotDraft>) =>
    updateBotDraft((current) => ({ ...current, ...patch }));

  const save = async () => {
    if (saving || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    if (!draft.displayName.trim()) {
      Dialog.alert(gt`Name is required`, gt`Give the bot a name.`);
      return;
    }
    if (draft.avatar.kind === "emoji" && !draft.avatar.emoji.trim()) {
      Dialog.alert(gt`Emoji is required`, gt`Add an emoji for the bot's avatar.`);
      return;
    }
    if (bot === null) {
      const input = botCreateFromDraft(draft);
      if (input === null) return;
      setSaving(true);
      const result = await create({ environmentId, input });
      setSaving(false);
      const error = failureMessage(result);
      if (error !== null) Dialog.alert(gt`Could not create bot`, error);
      if (result._tag === "Success") onDone();
      return;
    }
    const input = botUpdateFromDraft(bot, draft);
    if (input === null) {
      onDone();
      return;
    }
    setSaving(true);
    const result = await update({ environmentId, input });
    setSaving(false);
    const error = failureMessage(result);
    if (error !== null) Dialog.alert(gt`Could not save bot`, error);
    if (result._tag === "Success") onDone();
  };

  const confirmDelete = (target: Bot) =>
    Dialog.alert(
      gt`Delete "${{ name: target.displayName }}"?`,
      gt`Its threads stay, without the bot. Its persona, rules, memories and scheduled tasks are deleted. This cannot be undone.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt({ context: "verb, delete the bot" })`Delete`,
          style: "destructive",
          onPress: () => {
            setSaving(true);
            void remove({ environmentId, input: { id: target.id } }).then((result) => {
              setSaving(false);
              const error = failureMessage(result);
              if (error !== null) Dialog.alert(gt`Could not delete bot`, error);
              if (result._tag === "Success") onDone();
            });
          },
        },
      ],
    );

  return (
    <View className="gap-5">
      <View className="gap-5" pointerEvents={saving ? "none" : "auto"}>
        <SettingsSection
          title={gt({ context: "section heading for a bot's name and avatar" })`Bot`}
          footer={
            bot
              ? gt`Changes apply from each thread's next turn.`
              : gt`Creating a bot also starts its main thread.`
          }
        >
          <SettingsTextFieldRow
            label={gt`Name`}
            value={draft.displayName}
            placeholder={gt`e.g. Scout`}
            maxLength={64}
            disabled={disabled}
            onChange={(displayName) => setDraft({ displayName })}
          />
          <AvatarField
            draft={draft}
            disabled={disabled}
            onChange={(avatar) => setDraft({ avatar })}
          />
        </SettingsSection>

        <SettingsSection title={gt`Persona`} footer={gt`Who the bot is and how it talks.`}>
          <SettingsTextFieldRow
            label={gt`Persona`}
            value={draft.persona}
            multiline
            maxLength={12_000}
            disabled={disabled}
            onChange={(persona) => setDraft({ persona })}
          />
        </SettingsSection>

        <SettingsSection
          title={gt`Rules`}
          footer={gt`Standing rules sent with every turn, such as things it must never do.`}
        >
          <SettingsTextFieldRow
            label={gt`Rules`}
            value={draft.rules}
            multiline
            maxLength={12_000}
            disabled={disabled}
            onChange={(rules) => setDraft({ rules })}
          />
        </SettingsSection>

        <ModelChainSection
          environmentId={environmentId}
          draft={draft}
          disabled={disabled}
          onOpenPicker={(index) => navigation.navigate("SettingsBotModel", { index })}
        />

        <SettingsSection>
          <ListToggleRow
            label={gt`Primary bot`}
            description={gt`One bot can be primary. Making this one primary clears the others.`}
            value={draft.primary}
            disabled={disabled}
            onValueChange={(primary) => setDraft({ primary })}
          />
          <ListToggleRow
            label={gt`Private`}
            description={gt`Other bots can't read its threads through T3 tools, and its threads never run in full access. A shell can still reach its files.`}
            value={draft.private}
            disabled={disabled}
            onValueChange={(isPrivate) => setDraft({ private: isPrivate })}
          />
        </SettingsSection>

        {bot ? (
          <>
            <BotScheduledTasksSection environmentId={environmentId} botId={bot.id} />
            <SettingsSection
              title={gt({ context: "a bot's saved facts, not RAM" })`Memory`}
              footer={gt`Facts the bot saved, which you can read, change and delete.`}
            >
              <ListRow
                icon="brain"
                label={gt`Open memory`}
                onPress={() =>
                  navigation.navigate("SettingsBotMemory", { environmentId, botId: bot.id })
                }
              />
            </SettingsSection>
          </>
        ) : null}
      </View>
      <Button
        tone="primary"
        fullWidth
        loading={saving}
        disabled={!canWrite}
        onPress={() => void save()}
        label={saving ? gt`Saving…` : bot ? gt`Save bot` : gt`Create bot`}
      />
      {bot ? (
        <Button
          tone="danger"
          fullWidth
          disabled={disabled}
          onPress={() => confirmDelete(bot)}
          label={gt`Delete bot`}
        />
      ) : null}
    </View>
  );
}

function AvatarField(props: {
  readonly draft: BotDraft;
  readonly disabled: boolean;
  readonly onChange: (avatar: BotDraft["avatar"]) => void;
}) {
  const gt = useGT();
  const avatar = props.draft.avatar.kind === "emoji" ? props.draft.avatar : null;
  const color = avatar?.color ?? DEFAULT_BOT_AVATAR.color;
  return (
    <View className="flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
      <BotAvatar avatar={props.draft.avatar} displayName={props.draft.displayName} size={40} />
      <View className="min-w-0 flex-1 gap-2">
        <RNTextInput
          accessibilityLabel={gt`Emoji`}
          value={avatar?.emoji ?? ""}
          readOnly={props.disabled}
          maxLength={16}
          onChangeText={(emoji) => props.onChange({ kind: "emoji", emoji, color })}
          placeholder={DEFAULT_BOT_AVATAR.emoji}
          placeholderTextColorClassName="accent-foreground-muted"
          className="min-h-8 font-sans text-base text-foreground"
        />
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel={gt`Color`}
          className="flex-row flex-wrap gap-2"
        >
          {BOT_AVATAR_COLORS.map((option, index) => (
            <Pressable
              key={option}
              accessibilityRole="radio"
              accessibilityLabel={gt`Color ${{ number: index + 1 }}`}
              accessibilityState={{ checked: option === color, disabled: props.disabled }}
              disabled={props.disabled}
              hitSlop={4}
              onPress={() =>
                props.onChange({
                  kind: "emoji",
                  emoji: avatar?.emoji ?? DEFAULT_BOT_AVATAR.emoji,
                  color: option,
                })
              }
              className={cn(
                "size-7 rounded-full border-2 active:opacity-70",
                option === color ? "border-foreground" : "border-transparent",
              )}
              style={{ backgroundColor: option }}
            />
          ))}
        </View>
      </View>
    </View>
  );
}

function modelLabel(options: ReadonlyArray<ModelOption>, entry: BotDraft["modelChain"][number]) {
  const option = options.find(
    (candidate) =>
      candidate.selection.instanceId === entry.selection.instanceId &&
      candidate.selection.model === entry.selection.model,
  );
  return {
    label: option?.label ?? entry.selection.model,
    provider:
      option?.providerBadge?.displayName ?? option?.providerLabel ?? entry.selection.instanceId,
  };
}

function ModelChainSection(props: {
  readonly environmentId: EnvironmentId;
  readonly draft: BotDraft;
  readonly disabled: boolean;
  readonly onOpenPicker: (index: number) => void;
}) {
  const gt = useGT();
  const config = useEnvironmentServerConfig(props.environmentId);
  const options = buildModelOptions(config, null, undefined, null);
  const chain = props.draft.modelChain;
  const setChain = (modelChain: BotDraft["modelChain"]) =>
    updateBotDraft((current) => ({ ...current, modelChain }));
  return (
    <SettingsSection
      title={gt`Model chain`}
      footer={
        chain.length === 0
          ? gt`Empty: the bot's new threads use the default model.`
          : gt`New threads use the first available model, in this order.`
      }
    >
      {chain.map((entry, index) => {
        const { label, provider } = modelLabel(options, entry);
        return (
          <View
            key={entry.id}
            className={cn(
              "flex-row items-center gap-1 pr-2",
              index > 0 && "border-t border-border-subtle",
            )}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Model ${{ number: index + 1 }}, ${{ label }}`}
              disabled={props.disabled}
              onPress={() => props.onOpenPicker(index)}
              className="min-h-14 min-w-0 flex-1 flex-row items-center gap-3 px-4 py-2 active:opacity-70"
            >
              <Text className="w-5 text-right text-sm tabular-nums text-foreground-muted">
                {index + 1}
              </Text>
              <View className="min-w-0 flex-1">
                <Text textRole="body" className="text-foreground" numberOfLines={1}>
                  {label}
                </Text>
                <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                  {provider}
                </Text>
              </View>
            </Pressable>
            <Menu
              actions={[
                {
                  id: "up",
                  title: gt`Move up`,
                  attributes: { disabled: props.disabled || index === 0 },
                },
                {
                  id: "down",
                  title: gt`Move down`,
                  attributes: { disabled: props.disabled || index === chain.length - 1 },
                },
                {
                  id: "remove",
                  title: gt`Remove`,
                  attributes: { destructive: true, disabled: props.disabled },
                },
              ]}
              onPressAction={({ nativeEvent }) => {
                if (nativeEvent.event === "up") setChain(moveModelChainEntry(chain, index, -1));
                else if (nativeEvent.event === "down")
                  setChain(moveModelChainEntry(chain, index, 1));
                else if (nativeEvent.event === "remove")
                  setChain(chain.filter((candidate) => candidate.id !== entry.id));
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Actions for model ${{ number: index + 1 }}`}
                className="h-11 w-11 items-center justify-center"
              >
                <SymbolView
                  name="ellipsis"
                  size={18}
                  tintColorClassName="accent-icon"
                  type="monochrome"
                />
              </Pressable>
            </Menu>
          </View>
        );
      })}
      <View className={cn(chain.length > 0 && "border-t border-border-subtle")}>
        <ListActionRow
          icon="plus"
          label={gt`Add model`}
          disabled={props.disabled}
          onPress={() => props.onOpenPicker(chain.length)}
        />
      </View>
    </SettingsSection>
  );
}

function BotScheduledTasksSection(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
}) {
  const gt = useGT();
  const navigation = useNavigation<NativeStackNavigationProp<BotRoutes>>();
  const { startEditor } = useScheduledTaskEditor();
  const { availableTargets } = useSettingsEnvironmentFilter();
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
  );
  const tasks = query.data?.tasks.filter((task) => task.botId === props.botId);
  const environmentLabel =
    availableTargets.find((target) => target.environmentId === props.environmentId)?.label ?? "";
  let content: ReactNode;
  if (query.error) {
    content = <Text className="p-4 text-base text-danger-foreground">{query.error}</Text>;
  } else if (tasks === undefined) {
    content = (
      <Text className="p-4 text-base text-foreground-muted">{gt`Loading scheduled tasks…`}</Text>
    );
  } else if (tasks.length === 0) {
    content = (
      <Text className="p-4 text-sm text-foreground-muted">
        {gt`No scheduled tasks belong to this bot. Pick it as the owner when you edit a task.`}
      </Text>
    );
  } else {
    content = tasks.map((task) => (
      <ListRow
        key={task.id}
        icon="clock"
        label={task.title}
        detail={task.enabled ? undefined : gt`Paused`}
        onPress={() => {
          startEditor({
            environmentId: props.environmentId,
            environmentLabel,
            draft: editDraft(task),
          });
          navigation.navigate("SettingsScheduledTaskEdit");
        }}
      />
    ));
  }
  return (
    <SettingsSection title={gt`Scheduled tasks`}>
      {content}
      <ListRow
        icon="calendar.badge.clock"
        label={gt`Manage scheduled tasks`}
        onPress={() => navigation.navigate("SettingsScheduledTasks")}
      />
    </SettingsSection>
  );
}

export function SettingsBotModelRouteScreen({
  route,
}: StaticScreenProps<{ readonly index: number }>) {
  const navigation = useNavigation();
  const editor = useAtomValue(botEditorAtom);
  const config = useEnvironmentServerConfig(editor?.environmentId ?? null);
  const { index } = route.params;
  const entry = editor?.draft.modelChain[index] ?? null;
  const selectedModel = entry?.selection ?? null;
  const models = buildModelOptions(config, selectedModel, undefined, null);
  const selectedOption = models.find(
    (option) =>
      option.selection.instanceId === selectedModel?.instanceId &&
      option.selection.model === selectedModel.model,
  );
  const setSelection = (selection: NonNullable<typeof selectedModel>) =>
    updateBotDraft((draft) => {
      const chain = [...draft.modelChain];
      const current = chain[index];
      chain[index] = current ? { ...current, selection } : modelChainDraftEntry(selection);
      return { ...draft, modelChain: chain };
    });
  return (
    <ThreadSettingsPickerScreen
      environmentId={editor?.environmentId ?? null}
      projectId={null}
      cwd={null}
      providerGroups={groupByProvider(models)}
      selectedModel={selectedModel}
      // A bot keeps no prompt; reasoning stays in the selection's options.
      prompt=""
      onPromptChange={() => undefined}
      onSelectModel={(option) => setSelection(option.selection)}
      optionDescriptors={resolveProviderOptionDescriptors({
        capabilities: selectedOption?.capabilities,
        selections: selectedModel?.options,
      })}
      onUpdateOptionSelections={(options) => {
        if (selectedModel) setSelection({ ...selectedModel, options });
      }}
      runtimeMode={DEFAULT_RUNTIME_MODE}
      onClose={() => navigation.goBack()}
    />
  );
}
