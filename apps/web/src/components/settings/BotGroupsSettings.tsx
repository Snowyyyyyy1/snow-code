import {
  botGroupMemberChoices,
  botGroupMemberNames,
  botGroupMembersValid,
  toggleBotGroupMember,
} from "@t3tools/client-runtime/bots";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  BOT_GROUP_MAX_MEMBERS,
  BOT_GROUP_MIN_MEMBERS,
  type Bot,
  type BotGroup,
  type BotGroupMode,
  type BotId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import {
  MessageSquareIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { BotAvatar } from "../bots/BotAvatar";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { failureMessage } from "./botsSettings.logic";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const MODE_LABELS: Record<BotGroupMode, string | Msg> = {
  mention: msg({ context: "bot group chat mode" })`Only @-mentioned bots answer`,
  "round-robin": msg({ context: "bot group chat mode" })`Bots take turns`,
};
const GROUP_MODES: ReadonlyArray<BotGroupMode> = ["mention", "round-robin"];

/** Group chats: several bots in one thread, answering one at a time. */
export function BotGroupsSection({
  environmentId,
  bots,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<Bot>;
  readonly canWrite: boolean;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const groupsQuery = useEnvironmentQuery(
    serverEnvironment.botGroups({ environmentId, input: {} }),
    messages,
  );
  const [editing, setEditing] = useState<BotGroup | "new" | null>(null);
  const groups = groupsQuery.data?.groups ?? null;
  return (
    <SettingsSection
      {...setting("bot-groups")}
      variant="plain"
      headerAction={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={!canWrite}
          onClick={() => setEditing("new")}
        >
          <PlusIcon className="size-3" />
          <T>New group chat</T>
        </Button>
      }
    >
      {groupsQuery.error ? (
        <SettingsRow title={gt`Could not load group chats`} description={groupsQuery.error} />
      ) : groups === null ? (
        <SettingsRow title={gt`Loading group chats…`} role="status" />
      ) : groups.length === 0 ? (
        <SettingsRow
          title={gt`No group chats yet`}
          description={gt`Put two or more bots in one chat. Each answers from its own thread, one at a time.`}
        />
      ) : (
        groups.map((group) => (
          <BotGroupRow
            key={group.id}
            environmentId={environmentId}
            group={group}
            bots={bots}
            canWrite={canWrite}
            onEdit={() => setEditing(group)}
            onDeleted={groupsQuery.refresh}
          />
        ))
      )}
      {editing !== null ? (
        <BotGroupDialog
          environmentId={environmentId}
          group={editing === "new" ? null : editing}
          bots={bots}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            groupsQuery.refresh();
          }}
        />
      ) : null}
    </SettingsSection>
  );
}

function BotGroupRow({
  environmentId,
  group,
  bots,
  canWrite,
  onEdit,
  onDeleted,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: BotGroup;
  readonly bots: ReadonlyArray<Bot>;
  readonly canWrite: boolean;
  readonly onEdit: () => void;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const remove = useAtomCommand(serverEnvironment.deleteBotGroup, { label: "bot group delete" });
  const [busy, setBusy] = useState(false);
  const deleteGroup = async () => {
    const message = `${gt`Delete the group chat "${{ title: group.title }}"?`}\n${gt`Its thread and the members' threads stay. Messages there no longer reach the bots.`}`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    setBusy(true);
    const result = await remove({ environmentId, input: { id: group.id } });
    setBusy(false);
    onDeleted();
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not delete group chat`,
          description: failureMessage(result),
        }),
      );
    }
  };
  const openThread = () =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, group.threadId)),
    });
  return (
    <SettingsRow
      title={group.title}
      description={`${botGroupMemberNames(group, bots).join(", ")} · ${messages(MODE_LABELS[group.mode])}`}
      control={
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={openThread}>
            <MessageSquareIcon />
            <T context="verb, open the group chat's thread">Open</T>
          </Button>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={gt`Actions for ${{ title: group.title }}`}
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem disabled={!canWrite} onClick={onEdit}>
                <PencilIcon />
                <T>Edit</T>
              </MenuItem>
              <MenuSeparator />
              <MenuItem disabled={!canWrite} onClick={() => void deleteGroup()}>
                <Trash2Icon />
                <T context="verb, delete the group chat">Delete</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      }
    />
  );
}

function BotGroupDialog({
  environmentId,
  group,
  bots,
  onClose,
  onSaved,
}: {
  readonly environmentId: EnvironmentId;
  /** Null creates a new group. */
  readonly group: BotGroup | null;
  readonly bots: ReadonlyArray<Bot>;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const create = useAtomCommand(serverEnvironment.createBotGroup, { label: "bot group create" });
  const update = useAtomCommand(serverEnvironment.updateBotGroup, { label: "bot group update" });
  const [title, setTitle] = useState(group?.title ?? "");
  const [members, setMembers] = useState<ReadonlyArray<BotId>>(group?.members ?? []);
  const [mode, setMode] = useState<BotGroupMode>(group?.mode ?? "mention");
  const [saving, setSaving] = useState(false);
  const choices = botGroupMemberChoices(bots, members);
  const ready = title.trim().length > 0 && botGroupMembersValid(members);
  const submit = async () => {
    if (!ready || saving) return;
    setSaving(true);
    const result =
      group === null
        ? await create({ environmentId, input: { title: title.trim(), members, mode } })
        : await update({ environmentId, input: { id: group.id, members, mode } });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save group chat`,
            description: failureMessage(result),
          }),
        );
      }
      return;
    }
    onSaved();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {group === null ? <T>New group chat</T> : <T>Edit group chat</T>}
          </DialogTitle>
          <DialogDescription>
            <T>Members answer one at a time, each from its own thread in Auto.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            className="space-y-5"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {group === null ? (
              <div className="space-y-1.5">
                <Label htmlFor="bot-group-title">
                  <T>Title</T>
                </Label>
                <Input
                  id="bot-group-title"
                  autoFocus
                  maxLength={64}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </div>
            ) : null}
            <fieldset className="space-y-1.5" disabled={saving}>
              <legend className="text-sm font-medium">
                <T>Members</T>
              </legend>
              <div className="divide-y divide-border/60 rounded-lg border border-input bg-muted/25">
                {choices.map((bot) => (
                  <label
                    key={bot.id}
                    className="flex cursor-pointer items-center gap-3 px-3 py-2 transition-colors hover:bg-muted/40"
                  >
                    <Checkbox
                      checked={members.includes(bot.id)}
                      onCheckedChange={(checked) =>
                        setMembers((current) => toggleBotGroupMember(current, bot.id, checked))
                      }
                    />
                    <BotAvatar
                      avatar={bot.avatar}
                      displayName={bot.displayName}
                      source={{ environmentId, botId: bot.id }}
                      size="sm"
                    />
                    <span className="min-w-0 truncate text-sm">{bot.displayName}</span>
                  </label>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                {gt`Pick ${{ min: BOT_GROUP_MIN_MEMBERS }} to ${{ max: BOT_GROUP_MAX_MEMBERS }} bots. Private bots cannot join.`}
              </p>
            </fieldset>
            <div className="space-y-1.5">
              <Label htmlFor="bot-group-mode">
                <T>Who answers</T>
              </Label>
              <Select value={mode} onValueChange={(next) => setMode(next as BotGroupMode)}>
                <SelectTrigger size="sm" id="bot-group-mode">
                  <SelectValue>{messages(MODE_LABELS[mode])}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {GROUP_MODES.map((value) => (
                    <SelectItem key={value} value={value}>
                      {messages(MODE_LABELS[value])}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={saving} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={!ready || saving} onClick={() => void submit()}>
            {group === null ? <T>Create group chat</T> : <T>Save</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
