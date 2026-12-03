import {
  type Bot,
  botIdFromThreadTags,
  type ProjectId,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import type { BotSessionTools } from "@t3tools/provider-core/server/mcpSession";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as BotStore from "./BotStore.ts";

const offOutside = (
  names: ReadonlyArray<string>,
  allow: ReadonlyArray<string>,
  own: Readonly<Record<string, boolean>> | undefined,
  same: (left: string, right: string) => boolean,
): Record<string, boolean> => {
  const kept = Object.entries(own ?? {}).filter(
    ([name, on]) => !on || allow.some((a) => same(a, name)),
  );
  const off = names.filter((name) => !allow.some((a) => same(a, name))).map((n) => [n, false]);
  return Object.fromEntries([...kept, ...off]);
};

const exact = (left: string, right: string) => left === right;
const ignoringCase = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

/**
 * A thread's overrides under its bot. An allowlist turns every other server or skill off and
 * keeps the thread's own switches for the listed ones and every "off", so it never turns on
 * what settings or the thread keep off. Skills can only be switched off by name, so a skill
 * no provider has reported yet stays on.
 */
export function botToolOverrides(input: {
  readonly capabilities: Bot["capabilities"];
  readonly overrides: ThreadToolOverrides | undefined;
  readonly mcpServerNames: ReadonlyArray<string>;
  readonly skillNames: ReadonlyArray<string>;
}): ThreadToolOverrides | undefined {
  const { capabilities, overrides } = input;
  if (capabilities.mcp === "inherit" && capabilities.skills === "inherit") return overrides;
  return {
    ...overrides,
    ...(capabilities.mcp === "allowlist"
      ? {
          mcpServers: offOutside(
            input.mcpServerNames,
            capabilities.mcpAllow,
            overrides?.mcpServers,
            exact,
          ),
        }
      : {}),
    ...(capabilities.skills === "allowlist"
      ? {
          skills: offOutside(
            input.skillNames,
            capabilities.skillAllow,
            overrides?.skills,
            ignoringCase,
          ),
        }
      : {}),
  };
}

export function botSessionTools(bot: Bot, botDirectory: string): BotSessionTools {
  return {
    skillPluginDirectories: [botDirectory],
    toolRules: Object.fromEntries(
      Object.entries(bot.toolPermissions).filter(
        (entry): entry is [string, "ask" | "deny"] => entry[1] !== "allow",
      ),
    ),
    ...(bot.capabilities.tools === "allowlist"
      ? { builtinToolAllow: bot.capabilities.toolAllow }
      : {}),
  };
}

export interface ThreadBotTools {
  readonly overrides: ThreadToolOverrides | undefined;
  readonly bot: BotSessionTools | undefined;
}

/**
 * Reads a thread's bot when its session is prepared, so a new bot, a changed tag and an
 * inherited tag all apply the same way. Services are optional for runtimes built without bots.
 */
export const makeThreadBotTools = Effect.gen(function* () {
  const botStore = yield* Effect.serviceOption(BotStore.BotStore);
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const providers = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const path = yield* Effect.serviceOption(Path.Path);
  return Effect.fn("BotCapabilities.threadBotTools")(function* (
    settings: ServerSettings,
    thread: {
      readonly projectId: ProjectId | null;
      readonly tags?: ReadonlyArray<string> | undefined;
      readonly toolOverrides?: ThreadToolOverrides | undefined;
    },
  ) {
    const plain: ThreadBotTools = { overrides: thread.toolOverrides, bot: undefined };
    const botId = botIdFromThreadTags(thread.tags);
    if (
      botId === undefined ||
      Option.isNone(botStore) ||
      Option.isNone(config) ||
      Option.isNone(path)
    ) {
      return plain;
    }
    const found = yield* botStore.value.get(botId).pipe(Effect.option);
    // As with its identity, a thread whose bot is gone runs as a plain thread.
    if (Option.isNone(found)) return plain;
    const bot = found.value;
    const skillNames =
      bot.capabilities.skills === "allowlist" && Option.isSome(providers)
        ? (yield* providers.value.getProviders).flatMap((provider) =>
            [
              ...provider.skills,
              ...(provider.workspaceSnapshots ?? []).flatMap((snapshot) => snapshot.skills),
            ].map((skill) => skill.name),
          )
        : [];
    return {
      overrides: botToolOverrides({
        capabilities: bot.capabilities,
        overrides: thread.toolOverrides,
        mcpServerNames: Object.keys(
          resolveProjectSettings(settings, thread.projectId).settings.mcpServers,
        ),
        skillNames,
      }),
      bot: botSessionTools(bot, path.value.join(config.value.botsDir, bot.id)),
    } satisfies ThreadBotTools;
  });
});
