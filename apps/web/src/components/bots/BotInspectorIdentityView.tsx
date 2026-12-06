import { useAtomValue } from "@effect/atom-react";
import { moveModelChainEntry } from "@t3tools/client-runtime/bots";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type {
  Bot,
  BotAvatar as BotAvatarValue,
  BotUpdateInput,
  BotWorkStyle,
  EnvironmentId,
  ModelSelection,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { BotAvatarField } from "../settings/BotAvatarField";
import { failureMessage } from "../settings/botsSettings.logic";
import { scheduledTaskDefaultModel } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";

function reportSaveFailure(title: string, description: string) {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
}

export function BotInspectorIdentityView({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}) {
  const gt = useGT();
  const canWrite = useAtomValue(serverEnvironment.updateBot.permissionAtom(environmentId));
  const updateBot = useAtomCommand(serverEnvironment.updateBot);
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(providers, settings, null);
  const fallbackModel = scheduledTaskDefaultModel(settings, null, instanceEntries);

  const [displayName, setDisplayName] = useState(bot.displayName);
  const [persona, setPersona] = useState(bot.persona);
  const [rules, setRules] = useState(bot.rules);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);

  const savePatch = async (patch: Omit<BotUpdateInput, "id">) => {
    if (!canWrite) return;
    const outcome = await updateBot({
      environmentId,
      input: { id: bot.id, ...patch },
    });
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      reportSaveFailure(gt`Could not save bot`, failureMessage(outcome));
    }
  };

  const commitDisplayName = () => {
    const trimmed = displayName.trim();
    if (trimmed.length === 0) {
      setDisplayName(bot.displayName);
      return;
    }
    if (trimmed !== bot.displayName) {
      void savePatch({ displayName: trimmed });
    }
  };

  const commitPersona = () => {
    if (persona !== bot.persona) {
      void savePatch({ persona });
    }
  };

  const commitRules = () => {
    if (rules !== bot.rules) {
      void savePatch({ rules });
    }
  };

  const handleAvatarChange = (avatar: BotAvatarValue) => {
    void savePatch({ avatar });
  };

  const handleWorkStyleChange = (value: unknown) => {
    if (value !== "threads" && value !== "mixed" && value !== "here") return;
    const next: BotWorkStyle = value;
    if (next !== bot.workStyle) {
      void savePatch({ workStyle: next });
    }
  };

  const handlePrivateChange = (checked: boolean) => {
    if (checked !== bot.private) {
      void savePatch({ private: checked });
    }
  };

  const updateModelChain = (nextChain: ReadonlyArray<ModelSelection>) => {
    void savePatch({ modelChain: [...nextChain] });
  };

  const addModel = () => {
    if (fallbackModel === null) return;
    updateModelChain([...bot.modelChain, fallbackModel]);
  };

  const disabled = !canWrite || uploadingAvatar;

  return (
    <div className="space-y-4 p-3" data-testid="bot-inspector-identity">
      <div className="space-y-1.5">
        <Label htmlFor="bot-inspector-name">
          <T>Name</T>
        </Label>
        <Input
          id="bot-inspector-name"
          size="sm"
          value={displayName}
          disabled={disabled}
          onChange={(event) => setDisplayName(event.target.value)}
          onBlur={commitDisplayName}
        />
      </div>

      <BotAvatarField
        environmentId={environmentId}
        botId={bot.id}
        avatar={bot.avatar}
        displayName={displayName.trim() || bot.displayName}
        onChange={handleAvatarChange}
        onUploadingChange={setUploadingAvatar}
      />

      <div className="space-y-1.5">
        <Label>
          <T>Work style</T>
        </Label>
        <RadioGroup value={bot.workStyle} disabled={disabled} onValueChange={handleWorkStyleChange}>
          <label className="flex cursor-pointer items-start gap-2 rounded-md border border-border/70 px-2.5 py-2 text-xs">
            <Radio value="threads" className="mt-0.5" />
            <span className="space-y-0.5">
              <span className="block font-medium text-foreground">
                <T>New threads</T>
              </span>
              <span className="block text-muted-foreground">
                <T>Dispatches work into separate threads and keeps this chat clean.</T>
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2 rounded-md border border-border/70 px-2.5 py-2 text-xs">
            <Radio value="mixed" className="mt-0.5" />
            <span className="space-y-0.5">
              <span className="block font-medium text-foreground">
                <T>Mixed</T>
              </span>
              <span className="block text-muted-foreground">
                <T>Quick lookups stay here; longer work runs in a thread.</T>
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2 rounded-md border border-border/70 px-2.5 py-2 text-xs">
            <Radio value="here" className="mt-0.5" />
            <span className="space-y-0.5">
              <span className="block font-medium text-foreground">
                <T>Stay in chat</T>
              </span>
              <span className="block text-muted-foreground">
                <T>Runs all tool calls directly inside this conversation.</T>
              </span>
            </span>
          </label>
        </RadioGroup>
      </div>

      <div className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-2.5 py-2">
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-medium text-foreground">
            <T>Private</T>
          </p>
          <p className="text-xs text-muted-foreground">
            <T>Keep memory isolated and cap runtime mode to auto.</T>
          </p>
        </div>
        <Switch
          checked={bot.private}
          disabled={disabled}
          aria-label={gt`Private bot`}
          onCheckedChange={handlePrivateChange}
        />
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label>
            <T>Default model & fallback</T>
          </Label>
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={disabled || fallbackModel === null}
            onClick={addModel}
          >
            <PlusIcon className="size-3" />
            <T>Add model</T>
          </Button>
        </div>
        {bot.modelChain.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>Uses the workspace default model.</T>
          </p>
        ) : (
          <div className="space-y-1.5">
            {bot.modelChain.map((selection, index) => (
              <div
                key={`${selection.instanceId}:${selection.model}:${bot.modelChain.slice(0, index).filter((item) => item.instanceId === selection.instanceId && item.model === selection.model).length}`}
                className="flex items-center gap-1"
              >
                <div className="min-w-0 flex-1">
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
                    onInstanceModelChange={(instanceId, model) => {
                      const nextSelection = createModelSelection(instanceId, model);
                      updateModelChain(
                        bot.modelChain.map((item, itemIndex) =>
                          itemIndex === index ? nextSelection : item,
                        ),
                      );
                    }}
                  />
                </div>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={disabled || index === 0}
                  aria-label={gt`Move model up`}
                  onClick={() => updateModelChain(moveModelChainEntry(bot.modelChain, index, -1))}
                >
                  <ArrowUpIcon className="size-3" />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={disabled || index === bot.modelChain.length - 1}
                  aria-label={gt`Move model down`}
                  onClick={() => updateModelChain(moveModelChainEntry(bot.modelChain, index, 1))}
                >
                  <ArrowDownIcon className="size-3" />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={disabled}
                  aria-label={gt`Remove model`}
                  onClick={() =>
                    updateModelChain(bot.modelChain.filter((_, itemIndex) => itemIndex !== index))
                  }
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="bot-inspector-persona">
          <T>Persona</T>
        </Label>
        <Textarea
          id="bot-inspector-persona"
          size="sm"
          rows={5}
          value={persona}
          disabled={disabled}
          placeholder={gt`Who this bot is and how it should communicate…`}
          onChange={(event) => setPersona(event.target.value)}
          onBlur={commitPersona}
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="bot-inspector-rules">
          <T>Rules</T>
        </Label>
        <Textarea
          id="bot-inspector-rules"
          size="sm"
          rows={4}
          value={rules}
          disabled={disabled}
          placeholder={gt`Standing boundaries and instructions…`}
          onChange={(event) => setRules(event.target.value)}
          onBlur={commitRules}
        />
      </div>
    </div>
  );
}
