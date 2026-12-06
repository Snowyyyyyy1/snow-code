import { useAtomValue } from "@effect/atom-react";
import { characterRenderer, type BotCharacterRenderer } from "@t3tools/bot-character";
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
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_RUNTIME_MODE,
  type Bot,
  type BotId,
  type BotWorkStyle,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, TextInput as RNTextInput, View } from "react-native";
import { SvgXml } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { m } from "../../i18n/messages";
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
import { type BotPicture, pickBotPicture, uploadBotPicture } from "../bots/botPicture";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsBotSizeSection } from "./SettingsBotSizeSection";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsTextFieldRow } from "./components/SettingsTextFieldRow";
import {
  type BotAvatarChoice,
  type BotAvatarKind,
  botAvatarChoice,
  botAvatarProblem,
  chooseBotAvatarKind,
  chooseBotPicture,
  removeBotPicture,
} from "./botAvatarChoice";
import { failureMessage } from "./botCommandFailure";
import { useScheduledTaskEditor } from "./scheduled-task-editor";
import { BotImportSection, EnvironmentBotGroups } from "./SettingsBotGroupsRouteScreens";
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
  readonly avatarChoice: BotAvatarChoice;
};

// The draft lives in an atom so it survives while the model picker route is on top.
const botEditorAtom = Atom.make<BotEditor | null>(null).pipe(Atom.keepAlive);

function openBotEditor(environmentId: EnvironmentId, bot: Bot | null) {
  const draft = bot ? botToDraft(bot) : emptyBotDraft();
  appAtomRegistry.set(botEditorAtom, {
    environmentId,
    bot,
    initial: draft,
    draft,
    avatarChoice: botAvatarChoice(draft.avatar),
  });
}

function updateBotDraft(update: (draft: BotDraft) => BotDraft) {
  const editor = appAtomRegistry.get(botEditorAtom);
  if (editor) appAtomRegistry.set(botEditorAtom, { ...editor, draft: update(editor.draft) });
}

/** Changes the avatar of the edit that `initial` opened; a later edit is left alone. */
function updateBotAvatar(
  initial: BotDraft,
  update: (
    choice: BotAvatarChoice,
    avatar: BotDraft["avatar"],
  ) => { readonly choice: BotAvatarChoice; readonly avatar: BotDraft["avatar"] },
) {
  const editor = appAtomRegistry.get(botEditorAtom);
  if (editor?.initial !== initial) return;
  const next = update(editor.avatarChoice, editor.draft.avatar);
  appAtomRegistry.set(botEditorAtom, {
    ...editor,
    avatarChoice: next.choice,
    draft: { ...editor.draft, avatar: next.avatar },
  });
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
        <SettingsBotSizeSection />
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
    <>
      <SettingsSection title={environment.label}>
        {query.error ? (
          <Text className="p-4 text-base text-danger-foreground">{query.error}</Text>
        ) : bots === null ? (
          <Text className="p-4 text-base text-foreground-muted">{gt`Loading bots…`}</Text>
        ) : (
          bots.map((bot) => (
            <ListRow
              key={bot.id}
              leading={
                <BotAvatar
                  avatar={bot.avatar}
                  displayName={bot.displayName}
                  environmentId={environmentId}
                  botId={bot.id}
                  size={28}
                />
              }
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
      <EnvironmentBotGroups environmentId={environmentId} />
    </>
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
    switch (botAvatarProblem(editor.avatarChoice, draft.avatar)) {
      case "emoji-required":
        Dialog.alert(gt`Emoji is required`, gt`Add an emoji for the bot's avatar.`);
        return;
      case "picture-required":
        Dialog.alert(
          gt`Picture is required`,
          gt`Choose a picture for the bot's avatar, or pick another kind of avatar.`,
        );
        return;
      case "picture-uploading":
        Dialog.alert(gt`The picture is still uploading`, gt`Save again when the upload finishes.`);
        return;
      case null:
        break;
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
          <AvatarField editor={editor} disabled={disabled} />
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

        <WorkStyleSection
          value={draft.workStyle}
          disabled={disabled}
          onChange={(workStyle) => setDraft({ workStyle })}
        />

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
            <BotImportSection environmentId={environmentId} bot={bot} />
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

function AvatarField({
  editor,
  disabled,
}: {
  readonly editor: BotEditor;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const { environmentId, bot, initial, draft, avatarChoice: choice } = editor;
  const renderer = characterRenderer;
  const firstCharacter =
    renderer?.shapes[0] && renderer.colors[0]
      ? { kind: "character" as const, shape: renderer.shapes[0].id, color: renderer.colors[0].id }
      : null;
  const kinds: Array<{ readonly value: BotAvatarKind; readonly label: string }> = [
    { value: "emoji", label: gt({ context: "kind of bot avatar" })`Emoji` },
    { value: "image", label: gt({ context: "kind of bot avatar" })`Picture` },
    ...(renderer !== null || choice.kind === "character"
      ? [{ value: "character" as const, label: gt({ context: "kind of bot avatar" })`Character` }]
      : []),
  ];
  const choosePicture = async () => {
    let picture: BotPicture | null;
    try {
      picture = await pickBotPicture();
    } catch (error) {
      Dialog.alert(gt`Could not use this picture`, errorDisplayMessage(error, m) ?? String(error));
      return;
    }
    if (picture === null) return;
    const picked = picture;
    updateBotAvatar(initial, (current, avatar) => ({
      choice: { ...current, uploading: true },
      avatar,
    }));
    try {
      const assetId = await uploadBotPicture(environmentId, picked);
      updateBotAvatar(initial, (current, avatar) =>
        chooseBotPicture(current, avatar, assetId, picked.uri),
      );
    } catch (error) {
      updateBotAvatar(initial, (current, avatar) => ({
        choice: { ...current, uploading: false },
        avatar,
      }));
      Dialog.alert(
        gt`Could not upload the picture`,
        errorDisplayMessage(error, m) ?? String(error),
      );
    }
  };
  const showsPicture = draft.avatar.kind === "image";
  return (
    <View className="gap-3 border-t border-border-subtle px-4 py-3">
      <View className="flex-row items-center gap-3">
        <BotAvatar
          avatar={draft.avatar}
          displayName={draft.displayName}
          environmentId={environmentId}
          botId={bot?.id ?? null}
          previewUri={showsPicture ? choice.previewUri : null}
          size={48}
        />
        <SegmentedControl
          className="min-w-0 flex-1"
          variant="card"
          size="compact"
          options={kinds}
          selected={choice.kind}
          onSelect={(kind) => {
            if (disabled) return;
            updateBotAvatar(initial, (current, avatar) =>
              chooseBotAvatarKind(current, avatar, kind, firstCharacter),
            );
          }}
        />
      </View>
      {choice.kind === "emoji" ? (
        <EmojiAvatarPicker
          avatar={draft.avatar.kind === "emoji" ? draft.avatar : null}
          disabled={disabled}
          onChange={(avatar) => setBotAvatar(initial, avatar)}
        />
      ) : choice.kind === "image" ? (
        <View className="flex-row flex-wrap items-center gap-2">
          <Button
            size="compact"
            icon="photo"
            loading={choice.uploading}
            disabled={disabled || choice.uploading}
            label={
              choice.uploading
                ? gt`Uploading…`
                : choice.picture
                  ? gt`Change picture`
                  : gt`Choose picture`
            }
            onPress={() => void choosePicture()}
          />
          {choice.picture && !choice.uploading ? (
            <Button
              size="compact"
              tone="text"
              disabled={disabled}
              label={gt`Remove picture`}
              onPress={() => updateBotAvatar(initial, (current) => removeBotPicture(current))}
            />
          ) : null}
        </View>
      ) : renderer !== null ? (
        <CharacterAvatarPicker
          renderer={renderer}
          avatar={draft.avatar.kind === "character" ? draft.avatar : firstCharacter}
          disabled={disabled}
          onChange={(avatar) => setBotAvatar(initial, avatar)}
        />
      ) : (
        <Text className="text-sm text-foreground-muted">
          {gt`This app cannot draw characters, so it shows the bot's initial.`}
        </Text>
      )}
    </View>
  );
}

function setBotAvatar(initial: BotDraft, avatar: BotDraft["avatar"]) {
  updateBotAvatar(initial, (choice) => ({ choice, avatar }));
}

function ColorSwatches(props: {
  readonly colors: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly selected: string;
  readonly disabled: boolean;
  readonly onSelect: (id: string) => void;
}) {
  const gt = useGT();
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={gt`Color`}
      className="flex-row flex-wrap gap-2"
    >
      {props.colors.map((option, index) => (
        <Pressable
          key={option.id}
          accessibilityRole="radio"
          accessibilityLabel={gt`Color ${{ number: index + 1 }}`}
          accessibilityState={{ checked: option.id === props.selected, disabled: props.disabled }}
          disabled={props.disabled}
          hitSlop={4}
          onPress={() => props.onSelect(option.id)}
          className={cn(
            "size-7 rounded-full border-2 active:opacity-70",
            option.id === props.selected ? "border-foreground" : "border-transparent",
          )}
          style={{ backgroundColor: option.value }}
        />
      ))}
    </View>
  );
}

const EMOJI_COLORS = BOT_AVATAR_COLORS.map((color) => ({ id: color, value: color }));

function EmojiAvatarPicker(props: {
  readonly avatar: Extract<BotDraft["avatar"], { kind: "emoji" }> | null;
  readonly disabled: boolean;
  readonly onChange: (avatar: BotDraft["avatar"]) => void;
}) {
  const gt = useGT();
  const emoji = props.avatar?.emoji ?? DEFAULT_BOT_AVATAR.emoji;
  const color = props.avatar?.color ?? DEFAULT_BOT_AVATAR.color;
  return (
    <View className="gap-2">
      <RNTextInput
        accessibilityLabel={gt`Emoji`}
        value={props.avatar?.emoji ?? ""}
        readOnly={props.disabled}
        maxLength={16}
        onChangeText={(next) => props.onChange({ kind: "emoji", emoji: next, color })}
        placeholder={DEFAULT_BOT_AVATAR.emoji}
        placeholderTextColorClassName="accent-foreground-muted"
        className="min-h-8 font-sans text-base text-foreground"
      />
      <ColorSwatches
        colors={EMOJI_COLORS}
        selected={color}
        disabled={props.disabled}
        onSelect={(next) => props.onChange({ kind: "emoji", emoji, color: next })}
      />
    </View>
  );
}

const CHARACTER_OPTION_SIZE = 44;

function CharacterAvatarPicker(props: {
  readonly renderer: BotCharacterRenderer;
  readonly avatar: Extract<BotDraft["avatar"], { kind: "character" }> | null;
  readonly disabled: boolean;
  readonly onChange: (avatar: BotDraft["avatar"]) => void;
}) {
  const gt = useGT();
  const { renderer } = props;
  const shape = props.avatar?.shape ?? renderer.shapes[0]?.id ?? "";
  const color = props.avatar?.color ?? renderer.colors[0]?.id ?? "";
  // This app draws every material solid, but an edit here keeps the one picked elsewhere.
  const material = props.avatar?.material === undefined ? {} : { material: props.avatar.material };
  return (
    <View className="gap-3">
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={gt`Character`}
        className="flex-row flex-wrap gap-2"
      >
        {renderer.shapes.map((option) => (
          <Pressable
            key={`${option.id}:${color}`}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityState={{ checked: option.id === shape, disabled: props.disabled }}
            disabled={props.disabled}
            onPress={() =>
              props.onChange({ kind: "character", shape: option.id, color, ...material })
            }
            className={cn(
              "items-center justify-center rounded-xl border-2 active:opacity-70",
              option.id === shape ? "border-foreground" : "border-transparent",
            )}
          >
            <CharacterStill renderer={renderer} shape={option.id} color={color} />
          </Pressable>
        ))}
      </View>
      <ColorSwatches
        colors={renderer.colors}
        selected={color}
        disabled={props.disabled}
        onSelect={(next) => props.onChange({ kind: "character", shape, color: next, ...material })}
      />
    </View>
  );
}

/** One resting frame; its parent keys it by look, so the frame renders once. */
function CharacterStill(props: {
  readonly renderer: BotCharacterRenderer;
  readonly shape: string;
  readonly color: string;
}) {
  const [markup] = useState(() =>
    props.renderer
      .createPlayer({
        look: { shape: props.shape, color: props.color },
        state: "idle",
        size: CHARACTER_OPTION_SIZE,
      })
      .still(),
  );
  return <SvgXml xml={markup} width={CHARACTER_OPTION_SIZE} height={CHARACTER_OPTION_SIZE} />;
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

function WorkStyleSection(props: {
  readonly value: BotWorkStyle;
  readonly disabled: boolean;
  readonly onChange: (workStyle: BotWorkStyle) => void;
}) {
  const gt = useGT();
  const choices: ReadonlyArray<{
    readonly value: BotWorkStyle;
    readonly label: string;
    readonly description: string;
  }> = [
    {
      value: "threads",
      label: gt`Open a thread for any work`,
      description: gt`It talks and plans here. Anything that needs tools runs in a thread it opens, which reports back here.`,
    },
    {
      value: "mixed",
      label: gt`Quick work here, longer work in a thread`,
      description: gt`Short answers and a few lookups happen here. Code changes, builds, tests and research run in a thread.`,
    },
    {
      value: "here",
      label: gt`All work here`,
      description: gt`Everything happens in its main thread.`,
    },
  ];
  return (
    <SettingsSection
      title={gt`Work style`}
      footer={gt`Applies in its main thread. Threads it opens do their work themselves.`}
    >
      {choices.map((choice, index) => (
        <ListChoiceRow
          key={choice.value}
          label={choice.label}
          description={choice.description}
          selected={choice.value === props.value}
          separated={index > 0}
          disabled={props.disabled}
          onPress={() => props.onChange(choice.value)}
        />
      ))}
    </SettingsSection>
  );
}
