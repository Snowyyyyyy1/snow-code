import {
  type Bot,
  type BotId,
  DEFAULT_MODEL,
  type ModelSelection,
  type ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
  TurnItemId,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotStore from "./BotStore.ts";

export interface SkippedModel {
  readonly selection: ModelSelection;
  readonly reason: string;
}

export interface ModelPick {
  readonly selection: ModelSelection;
  /** Chain entries passed over before `selection`, in chain order. */
  readonly skipped: ReadonlyArray<SkippedModel>;
}

export function modelSelectionKey(selection: ModelSelection): string {
  return `${selection.instanceId}::${selection.model}`;
}

/**
 * Picks the next untried available entry in `chain` after a runtime failure.
 * Starts after `current` when it appears in `chain` (then wraps once to check any earlier untried
 * entries), never returning an entry in `triedKeys` or matching `current`.
 */
export function pickNextFromChain(
  chain: ReadonlyArray<ModelSelection>,
  current: ModelSelection,
  triedKeys: ReadonlySet<string>,
  reasonFor: (selection: ModelSelection) => string | null,
): ModelPick | null {
  if (chain.length === 0) return null;
  const currentKey = modelSelectionKey(current);
  const currentIndex = chain.findIndex((entry) => modelSelectionKey(entry) === currentKey);
  const ordered =
    currentIndex >= 0 ? [...chain.slice(currentIndex + 1), ...chain.slice(0, currentIndex)] : chain;
  const skipped: Array<SkippedModel> = [];
  const seen = new Set<string>([...triedKeys, currentKey]);
  for (const selection of ordered) {
    const key = modelSelectionKey(selection);
    if (seen.has(key)) continue;
    seen.add(key);
    const reason = reasonFor(selection);
    if (reason === null) return { selection, skipped };
    skipped.push({ selection, reason });
  }
  return null;
}

export function runtimeModelFailoverNotice(input: {
  readonly from: ModelSelection;
  readonly to: ModelSelection;
  readonly reason: string;
  readonly skipped: ReadonlyArray<SkippedModel>;
}): string {
  const lines = [
    `Switched from ${describe(input.from)} after ${input.reason}.`,
    ...input.skipped.map(({ selection, reason }) => `Skipped ${describe(selection)}: ${reason}.`),
    `Continuing with ${describe(input.to)}.`,
  ];
  return lines.join("\n");
}

/** Why `selection` cannot start a thread now, or null when it can. */
export function modelUnavailableReason(
  selection: ModelSelection,
  provider: ServerProvider | undefined,
  enabledForProject: boolean,
): string | null {
  if (provider === undefined) return `provider instance ${selection.instanceId} does not exist`;
  if (!provider.enabled) return `provider instance ${selection.instanceId} is disabled`;
  if (!enabledForProject)
    return `provider instance ${selection.instanceId} is off for this project`;
  if (!isProviderAvailable(provider)) {
    return provider.unavailableReason ?? `provider instance ${selection.instanceId} is unavailable`;
  }
  if (!provider.installed) return `provider instance ${selection.instanceId} is not installed`;
  if (provider.status !== "ready") {
    return provider.message ?? `provider instance ${selection.instanceId} is ${provider.status}`;
  }
  // A provider that lists no models accepts any slug.
  const offered =
    provider.models.length === 0 ||
    provider.models.some(
      (model) =>
        model.slug === selection.model ||
        model.aliases?.some((alias) => alias.toLowerCase() === selection.model.toLowerCase()),
    );
  return offered ? null : `provider instance ${selection.instanceId} does not offer this model`;
}

/** The first entry with no reason against it; an empty or exhausted chain falls back. */
export function pickFromChain(
  chain: ReadonlyArray<ModelSelection>,
  fallback: ModelSelection,
  reasonFor: (selection: ModelSelection) => string | null,
): ModelPick {
  const skipped: Array<SkippedModel> = [];
  for (const selection of chain) {
    const reason = reasonFor(selection);
    if (reason === null) return { selection, skipped };
    skipped.push({ selection, reason });
  }
  return { selection: fallback, skipped };
}

const describe = (selection: ModelSelection) => `${selection.model} (${selection.instanceId})`;

/** The note a thread shows when its bot's chain passed over models, or null when none were. */
export function modelFallbackNotice(pick: ModelPick): string | null {
  if (pick.skipped.length === 0) return null;
  const lines = pick.skipped.map(
    ({ selection, reason }) => `Skipped ${describe(selection)}: ${reason}.`,
  );
  return [...lines, `Using ${describe(pick.selection)}.`].join("\n");
}

export class BotThreads extends Context.Service<
  BotThreads,
  {
    /** Null when the bot no longer exists. */
    readonly get: (botId: BotId) => Effect.Effect<Bot | null>;
    /** Without a fallback, an empty or exhausted chain uses the project's default model. */
    readonly pickModel: (input: {
      readonly chain: ReadonlyArray<ModelSelection>;
      readonly projectId: ProjectId;
      readonly fallback?: ModelSelection;
    }) => Effect.Effect<ModelPick>;
    /** Picks the next untried available model in `chain` for runtime failover, or null when exhausted. */
    readonly pickNextModel?: (input: {
      readonly chain: ReadonlyArray<ModelSelection>;
      readonly projectId: ProjectId;
      readonly current: ModelSelection;
      readonly triedKeys: ReadonlySet<string>;
    }) => Effect.Effect<ModelPick | null>;
    /** Adds a completed system notice to the thread; `key` makes a retry update the same notice. */
    readonly postNotice: (input: {
      readonly threadId: ThreadId;
      readonly key: string;
      readonly title: string;
      readonly message: string;
    }) => Effect.Effect<void>;
  }
>()("t3/bots/BotThreads") {}

export const layer = Layer.effect(
  BotThreads,
  Effect.gen(function* () {
    const botStore = yield* BotStore.BotStore;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const eventSink = yield* EventSink.EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;

    const pickModel: BotThreads["Service"]["pickModel"] = Effect.fn("BotThreads.pickModel")(
      function* (input) {
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const fallback = input.fallback ??
          resolveProjectSettings(settings, input.projectId).settings.defaultModelSelection ?? {
            instanceId: ProviderInstanceId.make("codex"),
            model: DEFAULT_MODEL,
          };
        if (input.chain.length === 0) return { selection: fallback, skipped: [] };
        const snapshots = yield* providers.getProviders;
        return pickFromChain(input.chain, fallback, (selection) =>
          modelUnavailableReason(
            selection,
            snapshots.find((provider) => provider.instanceId === selection.instanceId),
            resolveProjectProviderInstanceEnabled(settings, input.projectId, selection.instanceId),
          ),
        );
      },
    );

    const pickNextModel: NonNullable<BotThreads["Service"]["pickNextModel"]> = Effect.fn(
      "BotThreads.pickNextModel",
    )(function* (input) {
      if (input.chain.length === 0) return null;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
      const snapshots = yield* providers.getProviders;
      return pickNextFromChain(input.chain, input.current, input.triedKeys, (selection) =>
        modelUnavailableReason(
          selection,
          snapshots.find((provider) => provider.instanceId === selection.instanceId),
          resolveProjectProviderInstanceEnabled(settings, input.projectId, selection.instanceId),
        ),
      );
    });

    const postNotice: BotThreads["Service"]["postNotice"] = Effect.fn("BotThreads.postNotice")(
      function* (input) {
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: yield* ids.allocate.event({ threadId: input.threadId }),
              type: "turn-item.updated",
              threadId: input.threadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`bot-notice:${input.threadId}:${input.key}`),
                threadId: input.threadId,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                // EventSink allocates the real position.
                ordinal: 0,
                status: "completed",
                title: input.title,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "system_notice",
                message: input.message,
              },
            },
          ],
        });
      },
      Effect.catchCause((cause) => Effect.logWarning("Could not post a bot notice", { cause })),
    );

    return {
      get: (botId) => botStore.get(botId).pipe(Effect.orElseSucceed(() => null)),
      pickModel,
      pickNextModel,
      postNotice,
    } satisfies BotThreads["Service"];
  }),
);
