import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import {
  botGroupMemberChoices,
  botGroupMemberNames,
  botGroupMembersValid,
  toggleBotGroupMember,
} from "@t3tools/client-runtime/bots";
import {
  BOT_GROUP_MAX_MEMBERS,
  BOT_GROUP_MIN_MEMBERS,
  type Bot,
  type BotGroup,
  type BotGroupMode,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useCallback, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentBots } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotAvatar } from "../bots/BotAvatar";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsTextFieldRow } from "./components/SettingsTextFieldRow";
import { failureMessage } from "./botCommandFailure";

type GroupRoutes = { SettingsBotGroupEdit: undefined };

const MODE_LABELS: Record<BotGroupMode, string | Msg> = {
  mention: msg({ context: "bot group chat mode" })`Only @-mentioned bots answer`,
  "round-robin": msg({ context: "bot group chat mode" })`Bots take turns`,
};
const GROUP_MODES: ReadonlyArray<BotGroupMode> = ["mention", "round-robin"];

type GroupEditor = {
  readonly environmentId: EnvironmentId;
  /** Null while creating one. */
  readonly group: BotGroup | null;
  readonly title: string;
  readonly members: BotGroup["members"];
  readonly mode: BotGroupMode;
};

const groupEditorAtom = Atom.make<GroupEditor | null>(null).pipe(Atom.keepAlive);

function updateGroupEditor(patch: Partial<GroupEditor>) {
  const editor = appAtomRegistry.get(groupEditorAtom);
  if (editor) appAtomRegistry.set(groupEditorAtom, { ...editor, ...patch });
}

/** Group chats in one environment: several bots in one thread, answering one at a time. */
export function EnvironmentBotGroups({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation<NativeStackNavigationProp<GroupRoutes>>();
  const query = useEnvironmentQuery(serverEnvironment.botGroups({ environmentId, input: {} }));
  const bots = useEnvironmentBots(environmentId);
  const canWrite = useAtomValue(serverEnvironment.createBotGroup.permissionAtom(environmentId));
  const { refresh } = query;
  // The editor is another route, so the list reloads when it comes back into view.
  useFocusEffect(
    useCallback(() => {
      refresh();
    }, [refresh]),
  );
  const groups = query.data?.groups ?? null;
  const open = (group: BotGroup | null) => {
    appAtomRegistry.set(groupEditorAtom, {
      environmentId,
      group,
      title: group?.title ?? "",
      members: group?.members ?? [],
      mode: group?.mode ?? "mention",
    });
    navigation.navigate("SettingsBotGroupEdit");
  };
  if (bots === null || bots.length === 0) return null;
  return (
    <SettingsSection
      title={gt`Bot group chats`}
      footer={gt`Put two or more bots in one chat. Each answers from its own thread, one at a time.`}
    >
      {query.error ? (
        <Text className="p-4 text-base text-danger-foreground">{query.error}</Text>
      ) : groups === null ? (
        <Text className="p-4 text-base text-foreground-muted">{gt`Loading group chats…`}</Text>
      ) : (
        groups.map((group) => (
          <ListRow
            key={group.id}
            icon="person.2"
            label={group.title}
            description={`${botGroupMemberNames(group, bots).join(", ")} · ${messages(MODE_LABELS[group.mode])}`}
            onPress={() => open(group)}
          />
        ))
      )}
      <ListActionRow
        icon="plus"
        label={gt`New group chat`}
        disabled={!canWrite}
        onPress={() => open(null)}
      />
    </SettingsSection>
  );
}

export function SettingsBotGroupEditRouteScreen() {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const openThread = useOpenThread();
  const editor = useAtomValue(groupEditorAtom);
  const bots = useEnvironmentBots(editor?.environmentId ?? null);
  const canWrite = useAtomValue(
    serverEnvironment.createBotGroup.permissionAtom(editor?.environmentId ?? ("" as EnvironmentId)),
  );
  const create = useAtomCommand(serverEnvironment.createBotGroup, { reportFailure: false });
  const update = useAtomCommand(serverEnvironment.updateBotGroup, { reportFailure: false });
  const remove = useAtomCommand(serverEnvironment.deleteBotGroup, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  if (editor === null) return <SettingsScreen title={gt`Group chat`}>{null}</SettingsScreen>;
  const { environmentId, group, title, members, mode } = editor;
  const disabled = saving || !canWrite;
  const ready = title.trim().length > 0 && botGroupMembersValid(members);
  const choices: ReadonlyArray<Bot> = botGroupMemberChoices(bots ?? [], members);

  const save = async () => {
    if (!ready || saving) return;
    setSaving(true);
    const result =
      group === null
        ? await create({ environmentId, input: { title: title.trim(), members, mode } })
        : await update({ environmentId, input: { id: group.id, members, mode } });
    setSaving(false);
    const error = failureMessage(result);
    if (error !== null) Dialog.alert(gt`Could not save group chat`, error);
    if (result._tag === "Success") navigation.goBack();
  };

  const confirmDelete = (target: BotGroup) =>
    Dialog.alert(
      gt`Delete the group chat "${{ title: target.title }}"?`,
      gt`Its thread and the members' threads stay. Messages there no longer reach the bots.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt({ context: "verb, delete the group chat" })`Delete`,
          style: "destructive",
          onPress: () => {
            setSaving(true);
            void remove({ environmentId, input: { id: target.id } }).then((result) => {
              setSaving(false);
              const error = failureMessage(result);
              if (error !== null) Dialog.alert(gt`Could not delete group chat`, error);
              if (result._tag === "Success") navigation.goBack();
            });
          },
        },
      ],
    );

  return (
    <SettingsScreen title={group?.title ?? gt`New group chat`}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <View className="gap-5" pointerEvents={saving ? "none" : "auto"}>
          {group === null ? (
            <SettingsSection
              footer={gt`Members answer one at a time, each from its own thread in Auto.`}
            >
              <SettingsTextFieldRow
                label={gt`Title`}
                value={title}
                maxLength={64}
                disabled={disabled}
                onChange={(next) => updateGroupEditor({ title: next })}
              />
            </SettingsSection>
          ) : null}
          <SettingsSection
            title={gt`Members`}
            footer={gt`Pick ${{ min: BOT_GROUP_MIN_MEMBERS }} to ${{ max: BOT_GROUP_MAX_MEMBERS }} bots. Private bots cannot join.`}
          >
            {choices.map((bot) => (
              <ListToggleRow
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
                label={bot.displayName}
                value={members.includes(bot.id)}
                disabled={disabled}
                onValueChange={(member) =>
                  updateGroupEditor({ members: toggleBotGroupMember(members, bot.id, member) })
                }
              />
            ))}
          </SettingsSection>
          <SettingsSection title={gt`Who answers`}>
            {GROUP_MODES.map((value, index) => (
              <ListChoiceRow
                key={value}
                label={messages(MODE_LABELS[value])}
                selected={mode === value}
                separated={index > 0}
                disabled={disabled}
                onPress={() => updateGroupEditor({ mode: value })}
              />
            ))}
          </SettingsSection>
        </View>
        <Button
          tone="primary"
          fullWidth
          loading={saving}
          disabled={disabled || !ready}
          onPress={() => void save()}
          label={group === null ? gt`Create group chat` : gt`Save`}
        />
        {group !== null ? (
          <>
            <Button
              fullWidth
              onPress={() =>
                openThread({
                  environmentId: String(environmentId),
                  threadId: String(group.threadId),
                })
              }
              label={gt`Open group chat`}
            />
            <Button
              tone="danger"
              fullWidth
              disabled={disabled}
              onPress={() => confirmDelete(group)}
              label={gt`Delete group chat`}
            />
          </>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}

/** Copies persona, rules and memories from another tool into this bot, never overwriting. */
export function BotImportSection({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}) {
  const gt = useGT();
  const canWrite = useAtomValue(serverEnvironment.importCindyBot.permissionAtom(environmentId));
  const importCindy = useAtomCommand(serverEnvironment.importCindyBot, { reportFailure: false });
  const importNowledge = useAtomCommand(serverEnvironment.importNowledgeBot, {
    reportFailure: false,
  });
  const run = (source: "cindy" | "nowledge", path: string) => {
    const trimmed = path.trim();
    if (trimmed.length === 0) return;
    const importBot = source === "cindy" ? importCindy : importNowledge;
    void importBot({ environmentId, input: { botId: bot.id, path: trimmed } }).then((result) => {
      const error = failureMessage(result);
      if (error !== null) {
        Dialog.alert(gt`Could not import`, error);
        return;
      }
      if (result._tag !== "Success") return;
      const { imported, skipped } = result.value;
      Dialog.alert(
        gt`Imported ${{ imported: imported.length }} into ${{ name: bot.displayName }}`,
        skipped.length === 0
          ? gt`Nothing was skipped.`
          : `${gt`Skipped ${{ skipped: skipped.length }}:`} ${skipped
              .map((entry) => `${entry.source} (${entry.reason})`)
              .join("; ")}`,
      );
    });
  };
  const ask = (source: "cindy" | "nowledge") =>
    Dialog.prompt({
      title: source === "cindy" ? gt`Import Cindy teammate folder` : gt`Import Nowledge Mem export`,
      message: gt`The server reads the path, so give its absolute path on the server's machine.`,
      initialValue: "",
      confirmText: gt`Import`,
      onConfirm: (path) => run(source, path),
    });
  return (
    <SettingsSection
      title={gt`Import into a bot`}
      footer={gt`Persona and rules fill only empty fields. Memories are added; digests and skills are skipped.`}
    >
      <ListRow
        icon="tray.and.arrow.down"
        label={gt`Import Cindy teammate folder`}
        disabled={!canWrite}
        onPress={() => ask("cindy")}
      />
      <ListRow
        icon="tray.and.arrow.down"
        label={gt`Import Nowledge Mem export`}
        disabled={!canWrite}
        onPress={() => ask("nowledge")}
      />
    </SettingsSection>
  );
}
