import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  type Bot,
  botDispatchedTag,
  botThreadTag,
  DEFAULT_SERVER_SETTINGS,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { botSessionTools, botToolOverrides, makeThreadBotTools } from "./botCapabilities.ts";
import * as BotStore from "./BotStore.ts";

const inherit: Bot["capabilities"] = {
  skills: "inherit",
  mcp: "inherit",
  tools: "inherit",
  skillAllow: [],
  mcpAllow: [],
  toolAllow: [],
};

const servers = ["github", "linear", "notion"];
const skills = ["Review", "deploy", "grill-me"];

describe("botToolOverrides", () => {
  it("leaves the thread's own switches alone when the bot inherits", () => {
    const overrides = { mcpServers: { linear: false }, skills: { deploy: true } };
    expect(
      botToolOverrides({
        capabilities: inherit,
        overrides,
        mcpServerNames: servers,
        skillNames: skills,
      }),
    ).toBe(overrides);
    expect(
      botToolOverrides({
        capabilities: inherit,
        overrides: undefined,
        mcpServerNames: servers,
        skillNames: skills,
      }),
    ).toBeUndefined();
  });

  it("turns off everything outside an allowlist and keeps the thread's switch on listed items", () => {
    const result = botToolOverrides({
      capabilities: {
        ...inherit,
        mcp: "allowlist",
        mcpAllow: ["github", "linear"],
        skills: "allowlist",
        skillAllow: ["review"],
      },
      // The thread turned linear off and notion on; the bot's list wins only outside itself.
      overrides: { mcpServers: { linear: false, notion: true }, skills: { deploy: true } },
      mcpServerNames: servers,
      skillNames: skills,
    });
    expect(result).toEqual({
      mcpServers: { linear: false, notion: false },
      skills: { deploy: false, "grill-me": false },
    });
  });

  it("limits only the kind in allowlist mode", () => {
    const result = botToolOverrides({
      capabilities: { ...inherit, mcp: "allowlist", mcpAllow: [] },
      overrides: { skills: { deploy: false } },
      mcpServerNames: servers,
      skillNames: skills,
    });
    expect(result).toEqual({
      mcpServers: { github: false, linear: false, notion: false },
      skills: { deploy: false },
    });
  });
});

describe("botSessionTools", () => {
  const bot = {
    capabilities: inherit,
    toolPermissions: { Bash: "ask", Write: "deny", Read: "allow" },
  } as unknown as Bot;

  it("drops allow, which only follows the runtime mode, and keeps ask and deny", () => {
    expect(botSessionTools(bot, "/state/bots/1")).toEqual({
      skillPluginDirectories: ["/state/bots/1"],
      toolRules: { Bash: "ask", Write: "deny" },
    });
  });

  it("names the only built-in tools in tools allowlist mode", () => {
    const listed = {
      ...bot,
      capabilities: { ...inherit, tools: "allowlist", toolAllow: ["Read", "Grep"] },
    } as Bot;
    expect(botSessionTools(listed, "/state/bots/1").builtinToolAllow).toEqual(["Read", "Grep"]);
  });
});

describe("makeThreadBotTools", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: {
      github: {
        enabled: true,
        transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
      },
      docs: {
        enabled: true,
        transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
      },
    },
  } as ServerSettings;
  const providers = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        skills: [{ name: "deploy", path: "/s/deploy", enabled: true }],
      } as unknown as ServerProvider,
    ]),
  });

  effectIt.effect("reads the bot from the thread's tag when its session is prepared", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-bot-tools-" });
      yield* Effect.gen(function* () {
        const bots = yield* BotStore.BotStore;
        const { botsDir } = yield* ServerConfig.ServerConfig;
        const bot = yield* bots.create({
          displayName: "Scout",
          capabilities: { ...inherit, mcp: "allowlist", mcpAllow: ["docs"], skills: "allowlist" },
          toolPermissions: { Bash: "deny" },
        });
        const threadBotTools = yield* makeThreadBotTools;
        const plain = {
          projectId: null,
          tags: ["pinned"],
          toolOverrides: { skills: { a: false } },
        };

        expect(yield* threadBotTools(settings, plain)).toEqual({
          overrides: plain.toolOverrides,
          bot: undefined,
        });
        expect(
          yield* threadBotTools(settings, { ...plain, tags: ["pinned", botDispatchedTag(bot.id)] }),
        ).toEqual({
          overrides: plain.toolOverrides,
          bot: undefined,
        });
        const tagged = yield* threadBotTools(settings, {
          ...plain,
          tags: ["pinned", botThreadTag(bot.id)],
        });
        expect(tagged.overrides).toEqual({
          mcpServers: { github: false },
          skills: { a: false, deploy: false },
        });
        expect(tagged.bot).toEqual({
          skillPluginDirectories: [`${botsDir}/${bot.id}`],
          toolRules: { Bash: "deny" },
        });
        // The resolved tools carry the rules and change the fingerprint a live process compares.
        const tools = resolveAgentTools(settings, null, tagged.overrides, tagged.bot);
        expect(tools.servers.map((server) => server.name)).toEqual(["docs"]);
        expect(tools.bot).toEqual(tagged.bot);
        expect(tools.fingerprint).not.toEqual(
          resolveAgentTools(settings, null, tagged.overrides).fingerprint,
        );

        yield* bots.delete(bot.id);
        expect(
          (yield* threadBotTools(settings, { ...plain, tags: [botThreadTag(bot.id)] })).bot,
        ).toBeUndefined();
      }).pipe(
        Effect.provide(
          Layer.mergeAll(BotStore.layer, providers).pipe(
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
