import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { Bot, EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  BotMessageSquareIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RadioIcon,
  SlidersHorizontalIcon,
  StarIcon,
  Trash2Icon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useRightPanelStore } from "../../rightPanelStore";
import { useEnvironmentBots } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { BotAvatar } from "../bots/BotAvatar";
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
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotAvatarField } from "./BotAvatarField";
import { BotGroupsSection } from "./BotGroupsSettings";
import { BotImportSection } from "./BotImportSettings";
import { DEFAULT_BOT_AVATAR, failureMessage, parseTelegramOwnerIds } from "./botsSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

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
  const navigate = useNavigate();
  const { environment } = useSettingsScope();
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const environmentId = connected ? environment.environmentId : null;
  const [creating, setCreating] = useState(false);
  const [telegramBotId, setTelegramBotId] = useState<Bot["id"] | null>(initialEditBotId ?? null);
  const canWrite = useAtomValue(
    serverEnvironment.createBot.permissionAtom(environmentId ?? ("" as EnvironmentId)),
  );
  const botsQuery = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.botsLive({ environmentId, input: {} }),
  );
  const bots = useEnvironmentBots(environmentId);
  const telegramBot = bots?.find((bot) => bot.id === telegramBotId) ?? null;

  const openBotInInspector = (bot: Bot, section: "overview" | "identity" = "overview") => {
    if (environmentId === null || bot.mainThreadId === null) return;
    const threadRef = scopeThreadRef(environmentId, bot.mainThreadId);
    useRightPanelStore.getState().openBotInspector(threadRef, section);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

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
              onOpenInspector={() => openBotInInspector(bot, "overview")}
              onConfigureTelegram={() => setTelegramBotId(bot.id)}
            />
          ))
        )}
      </SettingsSection>
      {environmentId !== null && bots !== null && bots.length > 0 ? (
        <>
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
            openBotInInspector(bot, "identity");
          }}
        />
      ) : null}
      {telegramBot && environmentId !== null ? (
        <BotTelegramDialog
          key={telegramBot.id}
          environmentId={environmentId}
          bot={telegramBot}
          canWrite={canWrite}
          onClose={() => setTelegramBotId(null)}
        />
      ) : null}
    </SettingsPageContainer>
  );
}

function BotRow({
  environmentId,
  bot,
  canWrite,
  onOpenInspector,
  onConfigureTelegram,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly canWrite: boolean;
  readonly onOpenInspector: () => void;
  readonly onConfigureTelegram: () => void;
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
          {bot.channels?.telegram?.enabled ? (
            <Badge variant="outline" size="sm">
              <T>Telegram</T>
            </Badge>
          ) : null}
        </span>
      }
      description={
        bot.persona.trim() ? (
          <span className="line-clamp-2">{bot.persona}</span>
        ) : (
          gt`Edit persona, rules, memories and model in its chat inspector.`
        )
      }
      control={
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={mainThreadId === null}
            onClick={onOpenInspector}
          >
            <SlidersHorizontalIcon />
            <T>Open inspector</T>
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
              <MenuItem onClick={onConfigureTelegram}>
                <RadioIcon />
                <T>Telegram channel</T>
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
  const [tagline, setTagline] = useState("");
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const submit = async () => {
    const name = displayName.trim();
    if (!name || saving || uploading) return;
    const persona = tagline.trim();
    setSaving(true);
    const result = await create({
      environmentId,
      input: {
        displayName: name,
        avatar,
        ...(persona.length > 0 ? { persona } : {}),
      },
    });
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
            <T>
              Creating a bot starts its main thread. Fine-tune persona, rules, memory and models in
              its inspector.
            </T>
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
            <Field
              label={gt`Short role (optional)`}
              hint={gt`One sentence describing what this bot helps with.`}
              htmlFor="bot-create-tagline"
            >
              <Input
                id="bot-create-tagline"
                maxLength={240}
                placeholder={gt`e.g. Personal coding partner and researcher`}
                value={tagline}
                onChange={(event) => setTagline(event.target.value)}
              />
            </Field>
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

function BotTelegramDialog({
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
  const getTelegramToken = useAtomCommand(serverEnvironment.getBotTelegramToken, {
    label: "bot telegram token status",
  });
  const updateBot = useAtomCommand(serverEnvironment.updateBot, { label: "bot telegram update" });
  const setTelegramToken = useAtomCommand(serverEnvironment.setBotTelegramToken, {
    label: "bot telegram token set",
  });
  const existing = bot.channels?.telegram;
  const [enabled, setEnabled] = useState(existing?.enabled ?? false);
  const [ownerIdsText, setOwnerIdsText] = useState((existing?.ownerUserIds ?? []).join(", "));
  const [tokenSet, setTokenSet] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [clearToken, setClearToken] = useState(false);
  const [saving, setSaving] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads guarded Telegram token presence once when the dialog opens
  useEffect(() => {
    if (!canWrite) return;
    let active = true;
    void getTelegramToken({ environmentId, input: { id: bot.id } }).then((outcome) => {
      if (active && outcome._tag === "Success") {
        setTokenSet(outcome.value.tokenSet);
      }
    });
    return () => {
      active = false;
    };
  }, [bot.id, canWrite, environmentId, getTelegramToken]);

  const submit = async () => {
    if (!canWrite || saving) return;
    const { ids, invalid } = parseTelegramOwnerIds(ownerIdsText);
    if (invalid.length > 0) {
      reportFailure(
        gt`Invalid Telegram user ID`,
        gt`Owner IDs must be positive numbers: ${{ value: invalid.join(", ") }}`,
      );
      return;
    }
    const trimmedToken = tokenInput.trim();
    setSaving(true);
    if (clearToken || trimmedToken.length > 0) {
      const tokenOutcome = await setTelegramToken({
        environmentId,
        input: { id: bot.id, token: clearToken ? null : trimmedToken },
      });
      if (tokenOutcome._tag === "Failure") {
        setSaving(false);
        if (!isAtomCommandInterrupted(tokenOutcome)) {
          reportFailure(gt`Could not save Telegram token`, failureMessage(tokenOutcome));
        }
        return;
      }
      setTokenSet(tokenOutcome.value.tokenSet);
    }
    const updateOutcome = await updateBot({
      environmentId,
      input: {
        id: bot.id,
        channels: {
          ...bot.channels,
          telegram: {
            enabled,
            ownerUserIds: ids,
          },
        },
      },
    });
    setSaving(false);
    if (updateOutcome._tag === "Failure") {
      if (!isAtomCommandInterrupted(updateOutcome)) {
        reportFailure(gt`Could not save Telegram channel`, failureMessage(updateOutcome));
      }
      return;
    }
    onClose();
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
            <T>
              Telegram · <Var>{bot.displayName}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Relay private Telegram messages into this bot's main thread. The BotFather token stays
              on the server.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <fieldset disabled={!canWrite || saving} className="space-y-4">
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 space-y-0.5">
                <Label htmlFor="bot-telegram-enabled">
                  <T>Enable Telegram relay</T>
                </Label>
                <p className="text-xs text-muted-foreground">
                  <T>Only messages from allowed owner user IDs are accepted.</T>
                </p>
              </div>
              <Switch
                id="bot-telegram-enabled"
                checked={enabled}
                onCheckedChange={setEnabled}
                aria-label={gt`Enable Telegram relay`}
              />
            </div>

            <Field
              label={gt`Allowed owner user IDs`}
              hint={gt`Comma-separated numeric Telegram user IDs.`}
              htmlFor="bot-telegram-owners"
            >
              <Input
                id="bot-telegram-owners"
                spellCheck={false}
                placeholder="123456789"
                value={ownerIdsText}
                onChange={(event) => setOwnerIdsText(event.target.value)}
              />
            </Field>

            <Field
              label={gt`Bot token`}
              hint={
                clearToken
                  ? gt`Stored token will be removed when saved.`
                  : tokenSet
                    ? gt`A token is already stored on this server. Paste a new one to replace it.`
                    : gt`Paste the token issued by BotFather.`
              }
              htmlFor="bot-telegram-token"
            >
              <div className="flex items-center gap-2">
                <Input
                  id="bot-telegram-token"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={tokenSet ? "••••••••••" : "123456:ABC-DEF…"}
                  value={tokenInput}
                  onChange={(event) => {
                    setTokenInput(event.target.value);
                    if (event.target.value.length > 0) setClearToken(false);
                  }}
                />
                {tokenSet && !clearToken ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setTokenInput("");
                      setClearToken(true);
                    }}
                  >
                    <T>Clear</T>
                  </Button>
                ) : null}
              </div>
            </Field>
          </fieldset>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={saving} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button size="sm" disabled={!canWrite || saving} onClick={() => void submit()}>
            <T>Save channel</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
