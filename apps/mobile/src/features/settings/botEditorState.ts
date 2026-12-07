import { StackActions } from "@react-navigation/native";
import { type BotDraft, botToDraft, emptyBotDraft } from "@t3tools/client-runtime/bots";
import type { Bot, EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { type BotAvatarChoice, botAvatarChoice } from "./botAvatarChoice";

export type BotEditor = {
  readonly environmentId: EnvironmentId;
  /** The bot as it was opened, or null while creating one. */
  readonly bot: Bot | null;
  readonly initial: BotDraft;
  readonly draft: BotDraft;
  readonly avatarChoice: BotAvatarChoice;
};

// The draft lives in an atom so it survives while the model picker route is on top.
export const botEditorAtom = Atom.make<BotEditor | null>(null).pipe(Atom.keepAlive);

export function openBotEditor(environmentId: EnvironmentId, bot: Bot | null) {
  const draft = bot ? botToDraft(bot) : emptyBotDraft();
  appAtomRegistry.set(botEditorAtom, {
    environmentId,
    bot,
    initial: draft,
    draft,
    avatarChoice: botAvatarChoice(draft.avatar),
  });
}

/** Opens the bot's settings page over the current page, such as its main thread, so Back returns. */
export function openBotSettings(
  navigation: { readonly dispatch: (action: ReturnType<typeof StackActions.push>) => void },
  environmentId: EnvironmentId,
  bot: Bot,
) {
  openBotEditor(environmentId, bot);
  navigation.dispatch(StackActions.push("SettingsBotEdit"));
}

export function updateBotDraft(update: (draft: BotDraft) => BotDraft) {
  const editor = appAtomRegistry.get(botEditorAtom);
  if (editor) appAtomRegistry.set(botEditorAtom, { ...editor, draft: update(editor.draft) });
}

/** Changes the avatar of the edit that `initial` opened; a later edit is left alone. */
export function updateBotAvatar(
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
