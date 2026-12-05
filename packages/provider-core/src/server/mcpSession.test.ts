import { describe, expect, it } from "vite-plus/test";
import { botToolRuleFor, withAgentDeviceEnvironment } from "./mcpSession.ts";

describe("device CLI environment", () => {
  it("preserves provider credentials and commands while routing devices to the owned daemon", () => {
    const environment = withAgentDeviceEnvironment(
      { PATH: "/provider/bin:/usr/bin", PROVIDER_KEY: "fixture" },
      {
        agentDeviceEnvironment: {
          PATH: "/t3/device/bin",
          PATH_SEPARATOR: ":",
          AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
          AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
        },
      },
    );
    expect(environment).toEqual({
      PATH: "/t3/device/bin:/provider/bin:/usr/bin",
      PROVIDER_KEY: "fixture",
      AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
    });
  });

  it("does not grant CLI access when device access was not supplied", () => {
    const environment = { PATH: "/usr/bin", PROVIDER_KEY: "fixture" };
    expect(withAgentDeviceEnvironment(environment, undefined)).toBe(environment);
    expect(withAgentDeviceEnvironment(environment, {})).toBe(environment);
  });
});

describe("bot tool rules", () => {
  const bot = {
    skillPluginDirectories: [],
    toolRules: { Bash: "ask", Write: "deny", mcp__docs__search: "deny" },
  } as const;

  it("matches a tool by its own name or by its approval kind", () => {
    expect(botToolRuleFor(bot, { name: "Bash" })).toBe("ask");
    expect(botToolRuleFor(bot, { requestKind: "command" })).toBe("ask");
    expect(botToolRuleFor(bot, { name: "mcp__docs__search" })).toBe("deny");
    expect(botToolRuleFor(bot, { name: "Read", requestKind: "file-read" })).toBeUndefined();
    expect(botToolRuleFor(undefined, { name: "Bash" })).toBeUndefined();
  });

  it("takes the strictest rule when a kind stands for several tools", () => {
    expect(botToolRuleFor(bot, { requestKind: "file-change" })).toBe("deny");
  });

  it("denies built-in tools outside an allowlist but leaves MCP tools to their server switch", () => {
    const listed = { ...bot, toolRules: {}, builtinToolAllow: ["Read", "Edit"] };
    expect(botToolRuleFor(listed, { name: "Bash" })).toBe("deny");
    expect(botToolRuleFor(listed, { requestKind: "command" })).toBe("deny");
    expect(botToolRuleFor(listed, { requestKind: "file-change" })).toBeUndefined();
    expect(botToolRuleFor(listed, { name: "mcp__docs__search" })).toBeUndefined();
  });
});
