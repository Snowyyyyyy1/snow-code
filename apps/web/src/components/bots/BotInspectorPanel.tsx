import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  isBotMemoryMaintenanceTask,
  type Bot,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ArrowLeftIcon,
  BrainIcon,
  ChevronRightIcon,
  ClockIcon,
  ExternalLinkIcon,
  RadioIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { type BotInspectorSection, useRightPanelStore } from "../../rightPanelStore";
import { useThreadBot, useThreadBotActivity } from "../../state/bots";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { failureMessage } from "../settings/botsSettings.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotAvatar } from "./BotAvatar";
import { BotHomeSection } from "./BotHomeSection";
import { BotInspectorCapabilitiesView } from "./BotInspectorCapabilitiesView";
import { BotInspectorIdentityView } from "./BotInspectorIdentityView";
import { BotInspectorMemoriesView } from "./BotInspectorMemoriesView";
import { BotInspectorRoutinesView } from "./BotInspectorRoutinesView";
import {
  BOT_MEMORY_INDEX_MAX_BYTES,
  botCapabilitiesCustomCount,
  botPromptFootprint,
  formatByteSize,
} from "./botInspector.logic";

function InspectorGroup({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="space-y-1.5">
      <h3 className="px-1 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
        {title}
      </h3>
      <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70 bg-card/40">
        {children}
      </div>
    </section>
  );
}

function InspectorRow({
  icon,
  title,
  subtitle,
  meta,
  testId,
  onClick,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly subtitle?: string;
  readonly meta?: ReactNode;
  readonly testId?: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted/60 text-muted-foreground">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium text-foreground">{title}</span>
        {subtitle ? (
          <span className="block truncate text-2xs text-muted-foreground">{subtitle}</span>
        ) : null}
      </span>
      {meta ? <span className="shrink-0 text-xs text-muted-foreground">{meta}</span> : null}
      <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
    </button>
  );
}

function BotInspectorChannelsView({
  environmentId,
  bot,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
}) {
  const gt = useGT();
  const canWrite = useAtomValue(serverEnvironment.updateBot.permissionAtom(environmentId));
  const updateBot = useAtomCommand(serverEnvironment.updateBot);
  const telegram = bot.channels?.telegram;

  const handleToggleTelegram = async (enabled: boolean) => {
    if (!canWrite || telegram === undefined) return;
    const outcome = await updateBot({
      environmentId,
      input: {
        id: bot.id,
        channels: {
          ...bot.channels,
          telegram: { ...telegram, enabled },
        },
      },
    });
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update channel`,
          description: failureMessage(outcome),
        }),
      );
    }
  };

  return (
    <div className="space-y-3 p-3" data-testid="bot-inspector-channels">
      {telegram ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-card/40 p-3">
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-medium text-foreground">
              <T>Telegram</T>
            </p>
            <p className="text-2xs text-muted-foreground">
              <T>
                Allowed owner IDs: <Var>{telegram.ownerUserIds.length}</Var>
              </T>
            </p>
          </div>
          <Switch
            checked={telegram.enabled}
            disabled={!canWrite}
            aria-label={gt`Enable Telegram channel`}
            onCheckedChange={(checked) => void handleToggleTelegram(checked)}
          />
        </div>
      ) : (
        <p className="py-4 text-center text-xs text-muted-foreground">
          <T>No channels configured for this bot.</T>
        </p>
      )}
      <Link
        to="/settings/bots"
        search={{ machine: environmentId, botId: bot.id }}
        className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        <ExternalLinkIcon className="size-3" />
        <T>Configure channel tokens in Settings</T>
      </Link>
    </div>
  );
}

export function BotInspectorPanel({
  threadRef,
  environmentId,
  section = "overview",
}: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly section?: BotInspectorSection;
}) {
  const gt = useGT();
  const bot = useThreadBot(threadRef);
  const activity = useThreadBotActivity(threadRef);
  const memoriesQuery = useEnvironmentQuery(
    bot === null
      ? null
      : serverEnvironment.botMemories({ environmentId, input: { botId: bot.id } }),
  );
  const tasksQuery = useEnvironmentQuery(
    bot === null ? null : serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );

  const navigateSection = (next: BotInspectorSection) => {
    useRightPanelStore.getState().setBotInspectorSection(threadRef, next);
  };

  if (bot === null) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
        <T>This thread is not linked to a bot.</T>
      </div>
    );
  }

  const memoryEntries = memoriesQuery.data?.entries ?? [];
  const pinnedMemoryCount = memoryEntries.filter((entry) => entry.pinned === true).length;
  const botRoutines = (tasksQuery.data?.tasks ?? []).filter(
    (task) => task.botId === bot.id && !isBotMemoryMaintenanceTask(task),
  );
  const customCapabilitiesCount = botCapabilitiesCustomCount(bot);
  const hasChannels = bot.channels?.telegram !== undefined;
  const footprint = botPromptFootprint(bot, memoryEntries);

  const subpageTitle =
    section === "identity"
      ? gt`Identity & Brain`
      : section === "memories"
        ? gt`Memories`
        : section === "capabilities"
          ? gt`Skills & Tools`
          : section === "routines"
            ? gt`Routines`
            : section === "channels"
              ? gt`Channels`
              : null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="bot-inspector-panel">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
        {section === "overview" ? (
          <div className="flex min-w-0 items-center gap-2">
            <BotAvatar
              avatar={bot.avatar}
              displayName={bot.displayName}
              source={{ environmentId, botId: bot.id }}
              activity={activity}
              size="base"
            />
            <div className="min-w-0">
              <p className="truncate text-xs font-semibold text-foreground">{bot.displayName}</p>
              <p className="truncate text-2xs text-muted-foreground">
                {bot.modelChain.length > 0 ? bot.modelChain[0]!.model : gt`Workspace default model`}
                {bot.private ? ` · ${gt`Private`}` : ""}
              </p>
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              data-testid="bot-inspector-back"
              onClick={() => navigateSection("overview")}
            >
              <ArrowLeftIcon className="size-3.5" />
              <T>Back</T>
            </Button>
            <span className="truncate text-xs font-semibold text-foreground">{subpageTitle}</span>
          </div>
        )}
        <Link
          to="/settings/bots"
          search={{ machine: environmentId }}
          aria-label={gt`Open full bot settings`}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-2xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
        >
          <ExternalLinkIcon className="size-3" />
          <T>Settings</T>
        </Link>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        {section === "overview" ? (
          <div className="space-y-4 p-3" data-testid="bot-inspector-overview">
            <BotHomeSection environmentId={environmentId} bot={bot} />
            <InspectorGroup title={gt`Identity & Brain`}>
              <InspectorRow
                icon={<SlidersHorizontalIcon className="size-3.5" />}
                title={gt`Identity, Persona & Model`}
                subtitle={
                  bot.modelChain.length > 0 ? bot.modelChain[0]!.model : gt`Workspace default model`
                }
                meta={
                  bot.private ? (
                    <Badge variant="outline" size="sm">
                      <T>Private</T>
                    </Badge>
                  ) : undefined
                }
                testId="bot-inspector-row-identity"
                onClick={() => navigateSection("identity")}
              />
            </InspectorGroup>

            <InspectorGroup title={gt`Knows`}>
              <InspectorRow
                icon={<BrainIcon className="size-3.5" />}
                title={gt`Memories`}
                subtitle={
                  pinnedMemoryCount > 0
                    ? gt`${{ count: pinnedMemoryCount }} pinned · always in chat`
                    : gt`Facts, preferences, and project notes`
                }
                meta={memoriesQuery.data === undefined ? "…" : String(memoryEntries.length)}
                testId="bot-inspector-row-memories"
                onClick={() => navigateSection("memories")}
              />
            </InspectorGroup>

            <InspectorGroup title={gt`Does & Rules`}>
              <InspectorRow
                icon={<ShieldIcon className="size-3.5" />}
                title={gt`Skills & Tools`}
                subtitle={gt`Skills, MCP servers, and tool permissions`}
                meta={
                  customCapabilitiesCount === 0 ? (
                    <T>Inherit</T>
                  ) : (
                    <Badge variant="outline" size="sm">
                      {customCapabilitiesCount}
                    </Badge>
                  )
                }
                testId="bot-inspector-row-capabilities"
                onClick={() => navigateSection("capabilities")}
              />
              <InspectorRow
                icon={<ClockIcon className="size-3.5" />}
                title={gt`Routines`}
                subtitle={gt`Scheduled runs and webhooks`}
                meta={tasksQuery.data === undefined ? "…" : String(botRoutines.length)}
                testId="bot-inspector-row-routines"
                onClick={() => navigateSection("routines")}
              />
              {hasChannels ? (
                <InspectorRow
                  icon={<RadioIcon className="size-3.5" />}
                  title={gt`Channels`}
                  subtitle={gt`Telegram relay`}
                  meta={
                    bot.channels?.telegram?.enabled ? (
                      <Badge variant="success" size="sm">
                        <T>On</T>
                      </Badge>
                    ) : (
                      <Badge variant="outline" size="sm">
                        <T>Off</T>
                      </Badge>
                    )
                  }
                  testId="bot-inspector-row-channels"
                  onClick={() => navigateSection("channels")}
                />
              ) : null}
            </InspectorGroup>

            <section className="space-y-1.5" data-testid="bot-inspector-footprint">
              <h3 className="px-1 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
                <T>Prompt footprint</T>
              </h3>
              <div className="space-y-1.5 rounded-lg border border-border/70 bg-card/40 px-3 py-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    <T>Identity text</T>
                  </span>
                  <span className="font-mono text-2xs tabular-nums text-foreground">
                    <T>
                      <Var>{formatByteSize(footprint.identityBytes)}</Var> · ≈{" "}
                      <Var>{footprint.identityTokens}</Var> tokens (est.)
                    </T>
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    <T>MEMORY.md index</T>
                  </span>
                  <span className="font-mono text-2xs tabular-nums text-foreground">
                    {memoriesQuery.data === undefined ? (
                      "…"
                    ) : (
                      <T>
                        <Var>{formatByteSize(footprint.memoryIndexBytes)}</Var> /{" "}
                        <Var>{formatByteSize(BOT_MEMORY_INDEX_MAX_BYTES)}</Var> · ≈{" "}
                        <Var>{footprint.memoryIndexTokens}</Var> tokens (est.)
                      </T>
                    )}
                  </span>
                </div>
              </div>
            </section>
          </div>
        ) : section === "identity" ? (
          <BotInspectorIdentityView
            key={`${bot.id}:${bot.updatedAt}`}
            environmentId={environmentId}
            bot={bot}
          />
        ) : section === "memories" ? (
          <BotInspectorMemoriesView environmentId={environmentId} bot={bot} />
        ) : section === "capabilities" ? (
          <BotInspectorCapabilitiesView environmentId={environmentId} bot={bot} />
        ) : section === "routines" ? (
          <BotInspectorRoutinesView environmentId={environmentId} bot={bot} />
        ) : (
          <BotInspectorChannelsView environmentId={environmentId} bot={bot} />
        )}
      </ScrollArea>
    </div>
  );
}
