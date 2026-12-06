import { useAtomValue } from "@effect/atom-react";
import { moveModelChainEntry } from "@t3tools/client-runtime/bots";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  BOT_MEMORY_TYPES,
  type Bot,
  type BotMemoryEntry,
  type BotMemoryType,
  type BotWorkStyle,
  type EnvironmentId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { Link, useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BotMessageSquareIcon,
  BrainIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  StarIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { cn } from "../../lib/utils";
import { useEnvironmentBots } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { BotAvatar } from "../bots/BotAvatar";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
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
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  DEFAULT_BOT_AVATAR,
  type BotDraft,
  type ModelChainDraftEntry,
  modelChainDraftEntry,
  type BotMemoryDraft,
  botMemoryEntryFromDraft,
  botMemoryToDraft,
  botToDraft,
  botUpdateFromDraft,
  emptyBotMemoryDraft,
  failureMessage,
} from "./botsSettings.logic";
import { BotAvatarField } from "./BotAvatarField";
import { BotGroupsSection } from "./BotGroupsSettings";
import { BotImportSection } from "./BotImportSettings";
import { BotSizeSection } from "./BotSizeSettings";
import { scheduledTaskDefaultModel } from "./scheduledTasksSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";

const MEMORY_TYPE_LABELS: Record<BotMemoryType, string | Msg> = {
  user: msg({ context: "bot memory type: facts about the user" })`User`,
  feedback: msg({ context: "bot memory type: corrections and preferences" })`Feedback`,
  project: msg({ context: "bot memory type" })`Project`,
  reference: msg({ context: "bot memory type: pointers to outside resources" })`Reference`,
};

function reportFailure(title: string, description: string) {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
}

function Field({
  label,
  hint,
  htmlFor,
  children,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly htmlFor?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function BotsSettings({
  initialEditBotId,
}: {
  readonly initialEditBotId?: Bot["id"] | undefined;
} = {}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { environment } = useSettingsScope();
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const environmentId = connected ? environment.environmentId : null;
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<Bot["id"] | null>(initialEditBotId ?? null);
  const [memoryBotId, setMemoryBotId] = useState<Bot["id"] | null>(null);
  const canWrite = useAtomValue(
    serverEnvironment.createBot.permissionAtom(environmentId ?? ("" as EnvironmentId)),
  );
  const botsQuery = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.botsLive({ environmentId, input: {} }),
  );
  const bots = useEnvironmentBots(environmentId);
  const editing = bots?.find((bot) => bot.id === editingId) ?? null;
  const memoryBot = bots?.find((bot) => bot.id === memoryBotId) ?? null;
  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("bots")}
        variant="plain"
        headerAction={
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={environmentId === null || !canWrite}
            onClick={() => setCreating(true)}
          >
            <PlusIcon className="size-3" />
            <T>New bot</T>
          </Button>
        }
      >
        {environmentId === null ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BotMessageSquareIcon />
              </EmptyMedia>
              <EmptyTitle>
                <T>No environment connected</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Connect an environment to manage its bots.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : botsQuery.error ? (
          <SettingsRow title={gt`Could not load bots`} description={botsQuery.error} />
        ) : bots === null ? (
          <SettingsRow title={gt`Loading bots…`} role="status" />
        ) : bots.length === 0 ? (
          <SettingsRow
            title={gt`No bots yet`}
            description={gt`A bot has its own name, persona and memory. It works in a main thread, and you can pick it in any thread.`}
          />
        ) : (
          bots.map((bot) => (
            <BotRow
              key={bot.id}
              environmentId={environmentId}
              bot={bot}
              canWrite={canWrite}
              onEdit={() => setEditingId(bot.id)}
              onOpenMemory={() => setMemoryBotId(bot.id)}
            />
          ))
        )}
      </SettingsSection>
      {environmentId !== null && bots !== null && bots.length > 0 ? (
        <>
          <BotSizeSection environmentId={environmentId} bots={bots} />
          <BotGroupsSection environmentId={environmentId} bots={bots} canWrite={canWrite} />
          <BotImportSection environmentId={environmentId} bots={bots} canWrite={canWrite} />
        </>
      ) : null}
      {creating && environmentId !== null ? (
        <BotCreateDialog
          environmentId={environmentId}
          onClose={() => setCreating(false)}
          onCreated={(bot) => {
            setCreating(false);
            setEditingId(bot.id);
          }}
        />
      ) : null}
      {editing && environmentId !== null ? (
        <BotEditorDialog
          key={editing.id}
          environmentId={environmentId}
          bot={editing}
          onClose={() => setEditingId(null)}
          onOpenMemory={() => setMemoryBotId(editing.id)}
        />
      ) : null}
      {memoryBot && environmentId !== null ? (
        <BotMemoryDialog
          key={memoryBot.id}
          environmentId={environmentId}
          bot={memoryBot}
          canWrite={canWrite}
          onClose={() => setMemoryBotId(null)}
        />
      ) : null}
    </SettingsPageContainer>
  );
}

function BotRow({
  environmentId,
  bot,
  canWrite,
  onEdit,
  onOpenMemory,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly canWrite: boolean;
  readonly onEdit: () => void;
  readonly onOpenMemory: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const remove = useAtomCommand(serverEnvironment.deleteBot, { label: "bot delete" });
  const [busy, setBusy] = useState(false);
  const deleteBot = async () => {
    const message = `${gt`Delete "${{ name: bot.displayName }}"?`}\n${gt`Its threads stay, without the bot. Its persona, rules, memories and scheduled tasks are deleted. This cannot be undone.`}`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    setBusy(true);
    const result = await remove({ environmentId, input: { id: bot.id } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt`Could not delete bot`, failureMessage(result));
    }
  };
  const mainThreadId = bot.mainThreadId;
  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-2">
          <BotAvatar
            avatar={bot.avatar}
            displayName={bot.displayName}
            source={{ environmentId, botId: bot.id }}
            size="sm"
          />
          <span className="truncate">{bot.displayName}</span>
          {bot.primary ? (
            <StarIcon
              aria-label={gt`Primary bot`}
              className="size-3.5 shrink-0 fill-current text-warning"
            />
          ) : null}
        </span>
      }
      description={
        bot.persona.trim() ? (
          <span className="line-clamp-2">{bot.persona}</span>
        ) : (
          gt`No persona yet.`
        )
      }
      control={
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={onEdit}>
            <PencilIcon />
            <T>Edit</T>
          </Button>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={gt`Actions for ${{ name: bot.displayName }}`}
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem
                disabled={mainThreadId === null}
                onClick={() => {
                  if (mainThreadId === null) return;
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(scopeThreadRef(environmentId, mainThreadId)),
                  });
                }}
              >
                <MessageSquareIcon />
                <T>Open main thread</T>
              </MenuItem>
              <MenuItem onClick={onOpenMemory}>
                <BrainIcon />
                <T context="a bot's saved facts, not RAM">Memory</T>
              </MenuItem>
              <MenuSeparator />
              <MenuItem disabled={!canWrite} onClick={() => void deleteBot()}>
                <Trash2Icon />
                <T context="verb, delete the bot">Delete</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      }
    />
  );
}

function BotCreateDialog({
  environmentId,
  onClose,
  onCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
  readonly onCreated: (bot: Bot) => void;
}) {
  const gt = useGT();
  const create = useAtomCommand(serverEnvironment.createBot, { label: "bot create" });
  const [displayName, setDisplayName] = useState("");
  const [avatar, setAvatar] = useState<Bot["avatar"]>(DEFAULT_BOT_AVATAR);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const submit = async () => {
    const name = displayName.trim();
    if (!name || saving || uploading) return;
    setSaving(true);
    const result = await create({ environmentId, input: { displayName: name, avatar } });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not create bot`, failureMessage(result));
      }
      return;
    }
    onCreated(result.value.bot);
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
            <T>New bot</T>
          </DialogTitle>
          <DialogDescription>
            <T>Creating a bot also starts its main thread.</T>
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
            <Field label={gt`Name`} htmlFor="bot-create-name">
              <Input
                id="bot-create-name"
                autoFocus
                maxLength={64}
                placeholder={gt`e.g. Scout`}
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </Field>
            <BotAvatarField
              environmentId={environmentId}
              botId={null}
              avatar={avatar}
              displayName={displayName}
              onChange={setAvatar}
              onUploadingChange={setUploading}
            />
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={saving} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            size="sm"
            disabled={!displayName.trim() || saving || uploading}
            onClick={() => void submit()}
          >
            <T>Create bot</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function BotEditorDialog({
  environmentId,
  bot,
  onClose,
  onOpenMemory,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly onClose: () => void;
  readonly onOpenMemory: () => void;
}) {
  const gt = useGT();
  const canWrite = useAtomValue(serverEnvironment.updateBot.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateBot, { label: "bot update" });
  const [draft, setDraft] = useState<BotDraft>(() => botToDraft(bot));
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const pendingUpdate = botUpdateFromDraft(bot, draft);
  const submit = async () => {
    if (saving || uploading) return;
    if (!draft.displayName.trim()) {
      reportFailure(gt`Name is required`, gt`Give the bot a name.`);
      return;
    }
    if (pendingUpdate === null) {
      onClose();
      return;
    }
    setSaving(true);
    const result = await update({ environmentId, input: pendingUpdate });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not save bot`, failureMessage(result));
      }
      return;
    }
    onClose();
  };
  return (
    <Dialog
      open
      // A stray click outside would discard the unsaved draft; Escape and Cancel still close it.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>
              Edit <Var>{bot.displayName}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>Changes apply from each thread's next turn.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <fieldset disabled={saving || !canWrite} className="min-w-0 space-y-5">
            <Field label={gt`Name`} htmlFor="bot-name">
              <Input
                id="bot-name"
                maxLength={64}
                value={draft.displayName}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, displayName: event.target.value }))
                }
              />
            </Field>
            <BotAvatarField
              environmentId={environmentId}
              botId={bot.id}
              avatar={draft.avatar}
              displayName={draft.displayName}
              onChange={(avatar) => setDraft((current) => ({ ...current, avatar }))}
              onUploadingChange={setUploading}
            />
            <Field
              label={gt`Persona`}
              hint={gt`Who the bot is and how it talks.`}
              htmlFor="bot-persona"
            >
              <Textarea
                id="bot-persona"
                className="max-h-64 overflow-y-auto"
                maxLength={12_000}
                value={draft.persona}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, persona: event.target.value }))
                }
              />
            </Field>
            <Field
              label={gt`Rules`}
              hint={gt`Standing rules sent with every turn, such as things it must never do.`}
              htmlFor="bot-rules"
            >
              <Textarea
                id="bot-rules"
                className="max-h-64 overflow-y-auto"
                maxLength={12_000}
                value={draft.rules}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, rules: event.target.value }))
                }
              />
            </Field>
            <BotWorkStyleField
              value={draft.workStyle}
              disabled={saving || !canWrite}
              onChange={(workStyle) => setDraft((current) => ({ ...current, workStyle }))}
            />
            <BotModelChainField
              environmentId={environmentId}
              chain={draft.modelChain}
              disabled={saving || !canWrite}
              onChange={(modelChain) => setDraft((current) => ({ ...current, modelChain }))}
            />
            <SwitchField
              id="bot-primary"
              label={gt`Primary bot`}
              description={gt`One bot can be primary. Making this one primary clears the others.`}
              checked={draft.primary}
              onCheckedChange={(primary) => setDraft((current) => ({ ...current, primary }))}
            />
            <SwitchField
              id="bot-private"
              label={gt`Private`}
              description={gt`Other bots can't read its threads through T3 tools, and its threads never run in full access. A shell can still reach its files.`}
              checked={draft.private}
              onCheckedChange={(isPrivate) =>
                setDraft((current) => ({ ...current, private: isPrivate }))
              }
            />
            <BotScheduledTasksField environmentId={environmentId} botId={bot.id} />
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <Label>
                  <T context="a bot's saved facts, not RAM">Memory</T>
                </Label>
                <p className="text-sm text-muted-foreground">
                  <T>Facts the bot saved, which you can read, change and delete.</T>
                </p>
              </div>
              <Button size="sm" variant="outline" type="button" onClick={onOpenMemory}>
                <BrainIcon />
                <T>Open memory</T>
              </Button>
            </div>
          </fieldset>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={saving} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            size="sm"
            disabled={!canWrite || saving || uploading}
            onClick={() => void submit()}
          >
            <T>Save bot</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function BotWorkStyleField({
  value,
  disabled,
  onChange,
}: {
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
    <div className="space-y-1.5">
      <Label id="bot-work-style-label">{gt`Work style`}</Label>
      <RadioGroup
        aria-labelledby="bot-work-style-label"
        value={value}
        disabled={disabled}
        onValueChange={(next) => onChange(next as BotWorkStyle)}
      >
        {choices.map((choice) => (
          <label
            key={choice.value}
            className={cn(
              "flex cursor-pointer items-start gap-3 rounded-lg border p-2.5 text-sm",
              choice.value === value ? "border-ring/60 bg-accent/40" : "border-border",
            )}
          >
            <span className="flex h-5 items-center">
              <Radio
                value={choice.value}
                aria-labelledby={`bot-work-style-${choice.value}`}
                aria-describedby={`bot-work-style-${choice.value}-description`}
              />
            </span>
            <span className="min-w-0 space-y-0.5">
              <span id={`bot-work-style-${choice.value}`} className="block font-medium">
                {choice.label}
              </span>
              <span
                id={`bot-work-style-${choice.value}-description`}
                className="block text-xs text-muted-foreground"
              >
                {choice.description}
              </span>
            </span>
          </label>
        ))}
      </RadioGroup>
      <p className="text-xs text-muted-foreground">
        <T>Applies in its main thread. Threads it opens do their work themselves.</T>
      </p>
    </div>
  );
}

function SwitchField({
  id,
  label,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onCheckedChange?: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0 space-y-1">
        <Label htmlFor={id}>{label}</Label>
        <p id={`${id}-description`} className="text-sm text-muted-foreground">
          {description}
        </p>
      </div>
      <Switch
        id={id}
        aria-describedby={`${id}-description`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </div>
  );
}

function BotModelChainField({
  environmentId,
  chain,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly chain: ReadonlyArray<ModelChainDraftEntry>;
  readonly disabled: boolean;
  readonly onChange: (chain: ReadonlyArray<ModelChainDraftEntry>) => void;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(providers, settings, null);
  const fallback = scheduledTaskDefaultModel(settings, null, instanceEntries);
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <Label>
            <T>Model chain</T>
          </Label>
          <p className="text-sm text-muted-foreground">
            {chain.length === 0
              ? gt`Empty: the bot's new threads use the default model.`
              : gt`New threads use the first available model, in this order.`}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          type="button"
          className="shrink-0"
          disabled={disabled || fallback === null}
          onClick={() => fallback && onChange([...chain, modelChainDraftEntry(fallback)])}
        >
          <PlusIcon />
          <T>Add model</T>
        </Button>
      </div>
      <ol className="space-y-1.5">
        {chain.map(({ id, selection }, index) => (
          <li key={id} className="flex items-center gap-1.5">
            <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
              {index + 1}
            </span>
            <ProviderModelPicker
              environmentId={environmentId}
              disabled={disabled}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={instanceEntries}
              modelOptionsByInstance={getCustomModelOptionsByInstance(
                settings,
                providers,
                selection.instanceId,
                selection.model,
              )}
              isComposerOwned={false}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              onInstanceModelChange={(instanceId, model) =>
                onChange(
                  chain.map((entry) =>
                    entry.id === id
                      ? { id, selection: createModelSelection(instanceId, model) }
                      : entry,
                  ),
                )
              }
            />
            <div className="ms-auto flex shrink-0 items-center">
              <Button
                size="icon-sm"
                variant="ghost"
                type="button"
                disabled={disabled || index === 0}
                aria-label={gt`Move model ${{ number: index + 1 }} up`}
                onClick={() => onChange(moveModelChainEntry(chain, index, -1))}
              >
                <ArrowUpIcon />
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                type="button"
                disabled={disabled || index === chain.length - 1}
                aria-label={gt`Move model ${{ number: index + 1 }} down`}
                onClick={() => onChange(moveModelChainEntry(chain, index, 1))}
              >
                <ArrowDownIcon />
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                type="button"
                disabled={disabled}
                aria-label={gt`Remove model ${{ number: index + 1 }}`}
                onClick={() => onChange(chain.filter((entry) => entry.id !== id))}
              >
                <XIcon />
              </Button>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

function BotScheduledTasksField({
  environmentId,
  botId,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: Bot["id"];
}) {
  const gt = useGT();
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const tasks = tasksQuery.data?.tasks.filter((task) => task.botId === botId);
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <Label>
          <T>Scheduled tasks</T>
        </Label>
        <Link
          to="/settings/scheduled-tasks"
          search={{ environmentId }}
          className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          <T>Manage scheduled tasks</T>
        </Link>
      </div>
      {tasksQuery.error ? (
        <p className="text-sm text-destructive">{tasksQuery.error}</p>
      ) : tasks === undefined ? (
        <p className="text-sm text-muted-foreground" role="status">
          <T>Loading scheduled tasks…</T>
        </p>
      ) : tasks.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No scheduled tasks belong to this bot. Pick it as the owner when you edit a task.</T>
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-md border">
          {tasks.map((task) => (
            <li key={task.id} className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="min-w-0 truncate text-sm">{task.title}</span>
              <span className="flex shrink-0 items-center gap-2">
                {task.enabled ? null : <Badge variant="outline">{gt`Paused`}</Badge>}
                <Link
                  to="/settings/scheduled-tasks"
                  search={{ environmentId, taskId: task.id }}
                  aria-label={gt`Edit ${{ title: task.title }}`}
                  className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  <T>Edit</T>
                </Link>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function MemoryUpdatedAt({ updatedAt }: { readonly updatedAt: string }) {
  const gt = useGT();
  const relative = useRelativeTimeState(updatedAt);
  if (relative.status !== "relative") return null;
  return (
    <span className="block text-2xs text-muted-foreground/70">
      {gt({ context: "when a bot memory was last saved, e.g. Updated 3d ago" })`Updated ${{
        time: relative.label,
      }}`}
    </span>
  );
}

function BotMemoryDialog({
  environmentId,
  bot,
  canWrite,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly canWrite: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const memoriesQuery = useEnvironmentQuery(
    serverEnvironment.botMemories({ environmentId, input: { botId: bot.id } }),
    messages,
  );
  const write = useAtomCommand(serverEnvironment.writeBotMemory, { label: "bot memory write" });
  const remove = useAtomCommand(serverEnvironment.deleteBotMemory, { label: "bot memory delete" });
  const [draft, setDraft] = useState<BotMemoryDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const entries = memoriesQuery.data?.entries ?? null;

  const deleteEntry = async (entry: Pick<BotMemoryEntry, "type" | "slug" | "name">) => {
    const message = `${gt`Delete the memory "${{ name: entry.name }}"?`}\n${gt`This cannot be undone.`}`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return false;
    setSaving(true);
    const result = await remove({
      environmentId,
      input: { botId: bot.id, type: entry.type, slug: entry.slug },
    });
    setSaving(false);
    memoriesQuery.refresh();
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not delete memory`, failureMessage(result));
      }
      return false;
    }
    return true;
  };

  const save = async () => {
    if (draft === null || saving) return;
    const entry = botMemoryEntryFromDraft(draft, entries ?? []);
    if (entry === null) {
      reportFailure(
        gt`Memory is incomplete`,
        gt`Add a one-line name and description. The body holds up to 4,000 characters.`,
      );
      return;
    }
    setSaving(true);
    const result = await write({ environmentId, input: { botId: bot.id, entry } });
    const moved = draft.key !== null && draft.key.type !== entry.type;
    const cleanup =
      result._tag === "Success" && moved && draft.key !== null
        ? await remove({ environmentId, input: { botId: bot.id, ...draft.key } })
        : null;
    setSaving(false);
    memoriesQuery.refresh();
    const failed =
      result._tag === "Failure" ? result : cleanup?._tag === "Failure" ? cleanup : null;
    if (failed !== null) {
      if (!isAtomCommandInterrupted(failed)) {
        reportFailure(gt`Could not save memory`, failureMessage(failed));
      }
      return;
    }
    setDraft(null);
  };

  return (
    <Dialog
      open
      disablePointerDismissal={draft !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>
              Memory · <Var>{bot.displayName}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Facts the bot keeps between threads. Its memory index goes with every turn; it reads
              an entry's body when it needs it.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {draft !== null ? (
            <fieldset disabled={saving || !canWrite} className="min-w-0 space-y-4">
              <div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
                <Field label={gt`Name`} htmlFor="bot-memory-name">
                  <Input
                    id="bot-memory-name"
                    maxLength={100}
                    value={draft.name}
                    onChange={(event) =>
                      setDraft((current) => current && { ...current, name: event.target.value })
                    }
                  />
                </Field>
                <Field label={gt`Type`} htmlFor="bot-memory-type">
                  <Select
                    value={draft.type}
                    onValueChange={(type) =>
                      setDraft((current) => current && { ...current, type: type as BotMemoryType })
                    }
                  >
                    <SelectTrigger size="sm" id="bot-memory-type">
                      <SelectValue>{messages(MEMORY_TYPE_LABELS[draft.type])}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {BOT_MEMORY_TYPES.map((type) => (
                        <SelectItem key={type} value={type}>
                          {messages(MEMORY_TYPE_LABELS[type])}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              </div>
              <Field
                label={gt`Description`}
                hint={gt`One line. This is the entry's line in the memory index.`}
                htmlFor="bot-memory-description"
              >
                <Input
                  id="bot-memory-description"
                  maxLength={200}
                  value={draft.description}
                  onChange={(event) =>
                    setDraft(
                      (current) => current && { ...current, description: event.target.value },
                    )
                  }
                />
              </Field>
              <Field
                label={gt({ context: "the text of a bot memory entry" })`Body`}
                htmlFor="bot-memory-body"
              >
                <Textarea
                  id="bot-memory-body"
                  className="max-h-72 overflow-y-auto"
                  maxLength={4_000}
                  value={draft.body}
                  onChange={(event) =>
                    setDraft((current) => current && { ...current, body: event.target.value })
                  }
                />
              </Field>
            </fieldset>
          ) : memoriesQuery.error ? (
            <p className="text-sm text-destructive">{memoriesQuery.error}</p>
          ) : entries === null ? (
            <p className="text-sm text-muted-foreground" role="status">
              <T>Loading memory…</T>
            </p>
          ) : entries.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No memories yet. The bot saves them as it learns, or you can add one.</T>
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {entries.map((entry) => (
                <li key={`${entry.type}/${entry.slug}`} className="flex items-start gap-2 py-2">
                  <button
                    type="button"
                    className="min-w-0 flex-1 cursor-pointer rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() => setDraft(botMemoryToDraft(entry))}
                  >
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{entry.name}</span>
                      <Badge variant="outline">{messages(MEMORY_TYPE_LABELS[entry.type])}</Badge>
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {entry.description}
                    </span>
                    {entry.updatedAt === undefined ? null : (
                      <MemoryUpdatedAt updatedAt={entry.updatedAt} />
                    )}
                  </button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={saving || !canWrite}
                    aria-label={gt`Delete memory ${{ name: entry.name }}`}
                    onClick={() => void deleteEntry(entry)}
                  >
                    <Trash2Icon />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter>
          {draft !== null ? (
            <>
              {draft.key !== null ? (
                <Button
                  variant="destructive-outline"
                  size="sm"
                  className="me-auto"
                  disabled={saving || !canWrite}
                  onClick={() => {
                    const key = draft.key;
                    if (key === null) return;
                    void deleteEntry({ ...key, name: draft.name }).then((deleted) => {
                      if (deleted) setDraft(null);
                    });
                  }}
                >
                  <T context="verb, delete the memory">Delete</T>
                </Button>
              ) : null}
              <Button variant="outline" size="sm" disabled={saving} onClick={() => setDraft(null)}>
                <T>Back</T>
              </Button>
              <Button size="sm" disabled={saving || !canWrite} onClick={() => void save()}>
                <T>Save memory</T>
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={!canWrite}
                onClick={() => setDraft(emptyBotMemoryDraft())}
              >
                <PlusIcon />
                <T>Add memory</T>
              </Button>
              <DialogClose render={<Button size="sm" />}>
                <T>Done</T>
              </DialogClose>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
