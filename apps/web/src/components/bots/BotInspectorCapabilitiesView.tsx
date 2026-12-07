import { useAtomValue } from "@effect/atom-react";
import {
  botToolPermissionEntries,
  formatAllowlistItems,
  parseAllowlistItems,
} from "@t3tools/client-runtime/bots";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type {
  Bot,
  BotCapabilities,
  BotCapabilityMode,
  BotToolPermission,
  EnvironmentId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { failureMessage } from "../settings/botsSettings.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";

const CAPABILITY_MODE_LABELS: Record<BotCapabilityMode, string> = {
  inherit: msg("Inherit"),
  allowlist: msg("Allowlist"),
};

const TOOL_PERMISSION_LABELS: Record<BotToolPermission, string> = {
  allow: msg("Allow"),
  ask: msg("Ask"),
  deny: msg("Deny"),
};

function CapabilitySection({
  title,
  description,
  mode,
  allowItems,
  suggestions,
  disabled,
  onModeChange,
  onAllowItemsChange,
}: {
  readonly title: string;
  readonly description: string;
  readonly mode: BotCapabilityMode;
  readonly allowItems: ReadonlyArray<string>;
  readonly suggestions: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onModeChange: (next: BotCapabilityMode) => void;
  readonly onAllowItemsChange: (next: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [text, setText] = useState(formatAllowlistItems(allowItems));

  const toggleSuggestion = (name: string) => {
    const current = new Set(allowItems);
    if (current.has(name)) current.delete(name);
    else current.add(name);
    const next = [...current];
    setText(formatAllowlistItems(next));
    onAllowItemsChange(next);
  };

  return (
    <div className="space-y-2 rounded-lg border border-border/70 bg-card/40 p-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-medium text-foreground">{title}</p>
          <p className="text-2xs text-muted-foreground">{description}</p>
        </div>
        <div className="w-28 shrink-0">
          <Select
            value={mode}
            disabled={disabled}
            onValueChange={(value) => {
              if (value === "inherit" || value === "allowlist") {
                onModeChange(value);
              }
            }}
          >
            <SelectTrigger size="sm" className="min-w-0" aria-label={title}>
              <SelectValue>{messages(CAPABILITY_MODE_LABELS[mode])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="inherit">{messages(CAPABILITY_MODE_LABELS.inherit)}</SelectItem>
              <SelectItem value="allowlist">
                {messages(CAPABILITY_MODE_LABELS.allowlist)}
              </SelectItem>
            </SelectPopup>
          </Select>
        </div>
      </div>

      {mode === "allowlist" ? (
        <div className="space-y-2 pt-1">
          {suggestions.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {suggestions.map((name) => {
                const selected = allowItems.includes(name);
                return (
                  <button
                    key={name}
                    type="button"
                    disabled={disabled}
                    onClick={() => toggleSuggestion(name)}
                    className="cursor-pointer disabled:cursor-not-allowed"
                  >
                    <Badge variant={selected ? "default" : "outline"} size="sm">
                      {name}
                    </Badge>
                  </button>
                );
              })}
            </div>
          ) : null}
          <Textarea
            size="sm"
            rows={2}
            disabled={disabled}
            aria-label={gt`${{ title }} allowlist`}
            placeholder={gt`Comma-separated names…`}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onBlur={() => {
              const parsed = parseAllowlistItems(text);
              setText(formatAllowlistItems(parsed));
              onAllowItemsChange(parsed);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

export function BotInspectorCapabilitiesView({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canWrite = useAtomValue(serverEnvironment.updateBot.permissionAtom(environmentId));
  const updateBot = useAtomCommand(serverEnvironment.updateBot);
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;

  const [newToolName, setNewToolName] = useState("");
  const [newToolPermission, setNewToolPermission] = useState<BotToolPermission>("ask");

  const knownSkills = [
    ...new Set(
      providers.flatMap((provider) => [
        ...provider.skills.map((skill) => skill.name),
        ...(provider.workspaceSnapshots ?? []).flatMap((snapshot) =>
          snapshot.skills.map((skill) => skill.name),
        ),
      ]),
    ),
  ].toSorted();
  const knownMcpServers = Object.keys(settings?.mcpServers ?? {}).toSorted();
  const permissionEntries = botToolPermissionEntries(bot.toolPermissions);

  const saveCapabilities = async (capabilities: BotCapabilities) => {
    if (!canWrite) return;
    const outcome = await updateBot({
      environmentId,
      input: { id: bot.id, capabilities },
    });
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not save capabilities`,
          description: failureMessage(outcome),
        }),
      );
    }
  };

  const saveToolPermissions = async (toolPermissions: Bot["toolPermissions"]) => {
    if (!canWrite) return;
    const outcome = await updateBot({
      environmentId,
      input: { id: bot.id, toolPermissions },
    });
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not save tool permissions`,
          description: failureMessage(outcome),
        }),
      );
    }
  };

  const handleAddToolRule = () => {
    const trimmed = newToolName.trim();
    if (trimmed.length === 0) return;
    void saveToolPermissions({
      ...bot.toolPermissions,
      [trimmed]: newToolPermission,
    });
    setNewToolName("");
  };

  return (
    <div className="space-y-3 p-3" data-testid="bot-inspector-capabilities">
      <CapabilitySection
        title={gt`Skills`}
        description={gt`Control which workspace and provider skills this bot can load.`}
        mode={bot.capabilities.skills}
        allowItems={bot.capabilities.skillAllow}
        suggestions={knownSkills}
        disabled={!canWrite}
        onModeChange={(skills) => void saveCapabilities({ ...bot.capabilities, skills })}
        onAllowItemsChange={(skillAllow) =>
          void saveCapabilities({ ...bot.capabilities, skillAllow: [...skillAllow] })
        }
      />

      <CapabilitySection
        title={gt`MCP servers`}
        description={gt`Restrict which MCP servers are active in this bot's threads.`}
        mode={bot.capabilities.mcp}
        allowItems={bot.capabilities.mcpAllow}
        suggestions={knownMcpServers}
        disabled={!canWrite}
        onModeChange={(mcp) => void saveCapabilities({ ...bot.capabilities, mcp })}
        onAllowItemsChange={(mcpAllow) =>
          void saveCapabilities({ ...bot.capabilities, mcpAllow: [...mcpAllow] })
        }
      />

      <CapabilitySection
        title={gt`Built-in tools`}
        description={gt`Optionally limit built-in tools to an explicit allowlist.`}
        mode={bot.capabilities.tools}
        allowItems={bot.capabilities.toolAllow}
        suggestions={[]}
        disabled={!canWrite}
        onModeChange={(tools) => void saveCapabilities({ ...bot.capabilities, tools })}
        onAllowItemsChange={(toolAllow) =>
          void saveCapabilities({ ...bot.capabilities, toolAllow: [...toolAllow] })
        }
      />

      <div className="space-y-2 rounded-lg border border-border/70 bg-card/40 p-2.5">
        <div className="space-y-0.5">
          <Label>
            <T>Tool permission rules</T>
          </Label>
          <p className="text-2xs text-muted-foreground">
            <T>Override individual tools to allow, ask for approval, or deny.</T>
          </p>
        </div>

        {permissionEntries.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No per-tool overrides configured.</T>
          </p>
        ) : (
          <div className="space-y-1.5">
            {permissionEntries.map(([toolName, permission]) => (
              <div
                key={toolName}
                className="flex items-center gap-1.5"
                data-testid={`bot-tool-rule:${toolName}`}
              >
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                  {toolName}
                </span>
                <div className="w-24 shrink-0">
                  <Select
                    value={permission}
                    disabled={!canWrite}
                    onValueChange={(value) => {
                      if (value !== "allow" && value !== "ask" && value !== "deny") return;
                      void saveToolPermissions({
                        ...bot.toolPermissions,
                        [toolName]: value,
                      });
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="min-w-0"
                      aria-label={gt`Permission for ${{ toolName }}`}
                    >
                      <SelectValue>{messages(TOOL_PERMISSION_LABELS[permission])}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="allow">
                        {messages(TOOL_PERMISSION_LABELS.allow)}
                      </SelectItem>
                      <SelectItem value="ask">{messages(TOOL_PERMISSION_LABELS.ask)}</SelectItem>
                      <SelectItem value="deny">{messages(TOOL_PERMISSION_LABELS.deny)}</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={!canWrite}
                  aria-label={gt`Remove rule for ${{ toolName }}`}
                  onClick={() => {
                    const next = Object.fromEntries(
                      Object.entries(bot.toolPermissions).filter(([key]) => key !== toolName),
                    );
                    void saveToolPermissions(next);
                  }}
                >
                  <Trash2Icon className="size-3" />
                </Button>
              </div>
            ))}
          </div>
        )}

        {canWrite ? (
          <div className="flex items-center gap-1.5 pt-1">
            <div className="min-w-0 flex-1">
              <Input
                size="sm"
                aria-label={gt`Tool name`}
                placeholder={gt`Tool name (e.g. Bash)`}
                value={newToolName}
                onChange={(event) => setNewToolName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    handleAddToolRule();
                  }
                }}
              />
            </div>
            <div className="w-24 shrink-0">
              <Select
                value={newToolPermission}
                onValueChange={(value) => {
                  if (value === "allow" || value === "ask" || value === "deny") {
                    setNewToolPermission(value);
                  }
                }}
              >
                <SelectTrigger size="sm" className="min-w-0" aria-label={gt`New tool permission`}>
                  <SelectValue>{messages(TOOL_PERMISSION_LABELS[newToolPermission])}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="allow">{messages(TOOL_PERMISSION_LABELS.allow)}</SelectItem>
                  <SelectItem value="ask">{messages(TOOL_PERMISSION_LABELS.ask)}</SelectItem>
                  <SelectItem value="deny">{messages(TOOL_PERMISSION_LABELS.deny)}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              disabled={newToolName.trim().length === 0}
              aria-label={gt`Add tool rule`}
              onClick={handleAddToolRule}
            >
              <PlusIcon className="size-3.5" />
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
