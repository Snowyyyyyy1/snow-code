import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { isBotMoveBusyRefusal } from "@t3tools/client-runtime/bots";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { Bot, BotMoveInput, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSavedEnvironmentLabels } from "../../state/use-remote-environment-registry";
import { failureMessage } from "./botCommandFailure";
import { SettingsSection } from "./components/SettingsSection";

type MoveTarget = { readonly id: EnvironmentId; readonly label: string };

/**
 * Which computer runs the bot, as the web inspector shows it: a way to move it to a linked one,
 * the move while it is under way (with a way to keep it here), or where the moved bot runs now.
 */
export function SettingsBotHomeSection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, bot } = props;
  const canWrite = useAtomValue(serverEnvironment.moveBot.permissionAtom(environmentId));
  const linked = useLinkedEnvironments(environmentId);
  // A phone is not a computer, so "this computer" would mislead: name the one that runs the bot.
  const machine = useSavedEnvironmentLabels().get(environmentId) ?? environmentId;
  const moveBot = useAtomCommand(serverEnvironment.moveBot, { reportFailure: false });
  const keepHere = useAtomCommand(serverEnvironment.keepBotHere, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const home = bot.home;
  const title = gt({ context: "section heading: the computer a bot runs on" })`Computer`;

  if (home?.state === "moved") {
    const mainThreadId = bot.mainThreadId;
    return (
      <SettingsSection title={title}>
        <ListRowLayout
          icon="desktopcomputer"
          label={gt`This bot runs on ${{ machine: home.label }} now`}
          description={gt`This copy is read-only.`}
        />
        {mainThreadId === null ? null : (
          <View className="border-t border-border-subtle">
            <ListActionRow
              icon="arrow.up.right"
              label={gt`Open the bot on ${{ machine: home.label }}`}
              // Its main thread here moved too, and opens where it continues.
              onPress={() =>
                navigation.dispatch(
                  StackActions.push("Thread", { environmentId, threadId: mainThreadId }),
                )
              }
            />
          </View>
        )}
      </SettingsSection>
    );
  }

  if (home?.state === "moving") {
    const keep = () =>
      Dialog.alert(
        gt`Keep ${{ name: bot.displayName }} on this computer?`,
        gt`The move to ${{ machine: home.label }} stops here.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          {
            text: gt`Keep it on this computer`,
            onPress: () =>
              Dialog.alert(
                gt`If ${{ machine: home.label }} already took it, you will have two copies of ${{ name: bot.displayName }} that each change on their own.`,
                gt`Keep it here anyway?`,
                [
                  { text: gt`Cancel`, style: "cancel" },
                  {
                    text: gt`Keep it on this computer`,
                    style: "destructive",
                    onPress: () => {
                      setPending(true);
                      void keepHere({ environmentId, input: { id: bot.id } }).then((outcome) => {
                        setPending(false);
                        const error = failureMessage(outcome);
                        if (error !== null) Dialog.alert(gt`Could not keep the bot here`, error);
                      });
                    },
                  },
                ],
              ),
          },
        ],
      );
    return (
      <SettingsSection title={title}>
        <ListRowLayout
          leading={<AppActivityIndicator size="small" />}
          label={gt`Moving to ${{ machine: home.label }}…`}
          description={
            home.lastError === undefined
              ? gt`It takes no changes until the move ends.`
              : gt`${{ machine: home.label }} has not answered: ${{ reason: home.lastError }}. The move tries again by itself.`
          }
        />
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="arrow.uturn.backward"
            label={gt`Keep it on this computer`}
            disabled={!canWrite}
            loading={pending}
            onPress={keep}
          />
        </View>
      </SettingsSection>
    );
  }

  const targets: ReadonlyArray<MoveTarget> = [...linked.entries()].map(([id, label]) => ({
    id,
    label,
  }));

  const move = async (target: MoveTarget, whenBusy?: BotMoveInput["whenBusy"]) => {
    setPending(true);
    const outcome = await moveBot({
      environmentId,
      input: {
        id: bot.id,
        environmentId: target.id,
        ...(whenBusy === undefined ? {} : { whenBusy }),
      },
    });
    setPending(false);
    if (outcome._tag !== "Failure" || isAtomCommandInterrupted(outcome)) return;
    if (isBotMoveBusyRefusal(squashAtomCommandFailure(outcome))) {
      Dialog.alert(
        gt`${{ name: bot.displayName }} is still replying. Wait for it to finish, or stop it now?`,
        undefined,
        [
          { text: gt`Cancel`, style: "cancel" },
          { text: gt`Wait, then move`, onPress: () => void move(target, "wait") },
          {
            text: gt`Stop it and move`,
            style: "destructive",
            onPress: () => void move(target, "stop"),
          },
        ],
      );
      return;
    }
    Dialog.alert(
      gt`Could not move ${{ name: bot.displayName }} to ${{ machine: target.label }}`,
      failureMessage(outcome) ?? undefined,
    );
  };

  const chooseTarget = () => {
    const heading = gt`Move ${{ name: bot.displayName }} to another computer`;
    if (targets.length === 0) {
      Dialog.alert(heading, gt`This computer has no linked computers.`, [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Link one in Settings`, onPress: () => navigation.navigate("Connections") },
      ]);
      return;
    }
    Dialog.alert(
      heading,
      gt`Its memories, skills, workspace files (up to 50 MiB), main conversation and scheduled tasks move with it. Its other threads stay here, read-only. Tool permissions and the Telegram token stay too: set them again there. This copy becomes read-only.`,
      [
        ...targets.map((target) => ({
          text: gt`Move to ${{ machine: target.label }}`,
          onPress: () => void move(target),
        })),
        { text: gt`Cancel`, style: "cancel" as const },
      ],
    );
  };

  return (
    <SettingsSection title={title}>
      <ListRowLayout icon="desktopcomputer" label={gt`Runs on ${{ machine }}`} />
      <View className="border-t border-border-subtle">
        <ListActionRow
          icon="arrow.right.circle"
          label={gt`Move to another computer…`}
          disabled={!canWrite || bot.mainThreadId === null}
          loading={pending}
          onPress={chooseTarget}
        />
      </View>
    </SettingsSection>
  );
}
