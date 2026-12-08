import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type ComputerUseDriverStatus,
  EnvironmentId,
  IsoDateTime,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ComputerUseService,
  type ComputerCallResult,
  type ComputerMcpSession,
  extractDisplayIdFromResult,
  isContractVersionDrift,
  makeWithHooks,
  parseCuaPermissionsJson,
  parseCuaVersion,
  validateAndPrepareComputerCall,
} from "./ComputerUseService.ts";

const readyStatus: ComputerUseDriverStatus = {
  available: true,
  binaryPath: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
  version: "0.73.1",
  daemonRunning: true,
  accessibility: true,
  screenRecording: true,
  checkedAt: IsoDateTime.make("2026-12-08T00:00:00.000Z"),
};

const baseRuntimeLayer = Layer.mergeAll(
  NodeServices.layer,
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

const testMcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

describe("ComputerUseService pure helpers & safety guardrails", () => {
  it("parses cua-driver version and permissions JSON", () => {
    expect(parseCuaVersion("cua-driver 0.73.1\n")).toBe("0.73.1");
    expect(parseCuaVersion("unknown")).toBeNull();
    expect(
      parseCuaPermissionsJson(
        JSON.stringify({
          daemon_running: true,
          accessibility: true,
          screen_recording: false,
        }),
      ),
    ).toEqual({
      daemonRunning: true,
      accessibility: true,
      screenRecording: false,
    });
    expect(parseCuaPermissionsJson("not-json")).toBeNull();
  });

  it("detects contract version drift messages", () => {
    expect(
      isContractVersionDrift("contract version 2026.01 does not match SDK version 2026.02"),
    ).toBe(true);
    expect(isContractVersionDrift("normal tool error")).toBe(false);
  });

  it("extracts display_id from structuredContent or text content", () => {
    expect(
      extractDisplayIdFromResult({
        tool: "agent_display",
        isError: false,
        content: [],
        structuredContent: { display_id: 42 },
      }),
    ).toBe(42);
    expect(
      extractDisplayIdFromResult({
        tool: "agent_display",
        isError: false,
        content: [{ type: "text", text: JSON.stringify({ display: { display_id: 7 } }) }],
      }),
    ).toBe(7);
  });

  it("blocks dangerous system hotkeys (HOTKEY_BLOCKED) including nested run_steps", () => {
    for (const args of [
      { keys: ["cmd", "ctrl", "q"] },
      { keys: ["Command", "Shift", "Q"] },
      { keys: ["ctrl", "alt", "delete"] },
      { keys: ["super", "l"] },
      { keys: "ctrl+cmd+power" },
    ]) {
      const verdict = validateAndPrepareComputerCall({
        tool: "hotkey",
        arguments: args,
        allowForeground: false,
        virtualDisplayMode: "auto",
      });
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.error.code).toBe("HOTKEY_BLOCKED");
    }

    const nestedVerdict = validateAndPrepareComputerCall({
      tool: "run_steps",
      arguments: {
        steps: [
          { tool: "click", args: { pid: 100, element_token: "s1:1" } },
          { tool: "hotkey", args: { keys: ["ctrl", "cmd", "q"] } },
        ],
      },
      allowForeground: false,
      virtualDisplayMode: "auto",
    });
    expect(nestedVerdict.ok).toBe(false);
    if (!nestedVerdict.ok) expect(nestedVerdict.error.code).toBe("HOTKEY_BLOCKED");
  });

  it("blocks password fields and credential/security apps (SENSITIVE_TARGET_BLOCKED)", () => {
    for (const call of [
      { tool: "type_text", arguments: { pid: 10, role: "AXSecureTextField", text: "abc" } },
      { tool: "launch_app", arguments: { bundle_id: "com.apple.keychainaccess" } },
      { tool: "click", arguments: { pid: 10, label: "Enter password" } },
      { tool: "get_window_state", arguments: { app_name: "1Password" } },
    ]) {
      const verdict = validateAndPrepareComputerCall({
        tool: call.tool,
        arguments: call.arguments,
        allowForeground: false,
        virtualDisplayMode: "auto",
      });
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.error.code).toBe("SENSITIVE_TARGET_BLOCKED");
    }
  });

  it("defaults window actions to background and blocks unauthorized foreground takeover", () => {
    const bgClick = validateAndPrepareComputerCall({
      tool: "click",
      arguments: { pid: 123, element_token: "s1:4" },
      allowForeground: false,
      virtualDisplayMode: "auto",
    });
    expect(bgClick.ok).toBe(true);
    if (bgClick.ok) {
      expect(bgClick.preparedArgs.delivery_mode).toBe("background");
    }

    for (const call of [
      { tool: "click", arguments: { pid: 123, x: 10, y: 10, delivery_mode: "foreground" } },
      { tool: "bring_to_front", arguments: { pid: 123 } },
      { tool: "get_desktop_state", arguments: {} },
      {
        tool: "click",
        arguments: { target: { kind: "desktop", display_id: "primary" }, x: 5, y: 5 },
      },
    ]) {
      const blocked = validateAndPrepareComputerCall({
        tool: call.tool,
        arguments: call.arguments,
        allowForeground: false,
        virtualDisplayMode: "auto",
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.error.code).toBe("FOREGROUND_NOT_AUTHORIZED");
    }

    const authorized = validateAndPrepareComputerCall({
      tool: "click",
      arguments: { pid: 123, x: 10, y: 10, delivery_mode: "foreground" },
      allowForeground: true,
      virtualDisplayMode: "auto",
    });
    expect(authorized.ok).toBe(true);
  });

  it("rejects virtual display creation when mode is off and invalid kill_app pids", () => {
    const offCreate = validateAndPrepareComputerCall({
      tool: "agent_display",
      arguments: { action: "create" },
      allowForeground: false,
      virtualDisplayMode: "off",
    });
    expect(offCreate.ok).toBe(false);
    if (!offCreate.ok) expect(offCreate.error.code).toBe("VIRTUAL_DISPLAY_DISABLED");

    const offList = validateAndPrepareComputerCall({
      tool: "agent_display",
      arguments: { action: "list" },
      allowForeground: false,
      virtualDisplayMode: "off",
    });
    expect(offList.ok).toBe(true);

    const badKill = validateAndPrepareComputerCall({
      tool: "kill_app",
      arguments: { pid: 1 },
      allowForeground: false,
      virtualDisplayMode: "auto",
    });
    expect(badKill.ok).toBe(false);
    if (!badKill.ok) expect(badKill.error.code).toBe("INVALID_TARGET");
  });
});

describe("ComputerUseService lifecycle, virtual display policy, and drift recovery", () => {
  it.effect(
    "defaults to background mode without creating a virtual display, tracks on-demand displays, and destroys them on cleanupThread",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
        let closed = false;
        const fakeSession: ComputerMcpSession = {
          listTools: async () => [
            { name: "click", description: "Click element", inputSchema: { type: "object" } },
            {
              name: "agent_display",
              description: "Manage virtual display",
              inputSchema: { type: "object" },
            },
          ],
          callTool: async (tool, args): Promise<ComputerCallResult> => {
            calls.push({ tool, args: { ...args } });
            if (tool === "agent_display" && args.action === "create") {
              return {
                tool,
                isError: false,
                content: [{ type: "text", text: JSON.stringify({ display_id: 99 }) }],
                structuredContent: { display_id: 99, width: 1920, height: 1080 },
              };
            }
            return { tool, isError: false, content: [{ type: "text", text: "ok" }] };
          },
          close: async () => {
            closed = true;
          },
          isAlive: () => !closed,
        };

        const service = yield* makeWithHooks({
          detectBinary: () => Effect.succeed(readyStatus.binaryPath),
          probeDriver: () => Effect.succeed(readyStatus),
          openSession: () => Effect.succeed(fakeSession),
        });

        const threadId = ThreadId.make("thread:cua-auto");
        const compactList = yield* service.listTools({ threadId });
        expect(compactList.available).toBe(true);
        expect(compactList.virtualDisplayMode).toBe("auto");
        expect(compactList.tools[0]?.inputSchema).toBeUndefined();

        const namedList = yield* service.listTools({ threadId, names: ["agent_display"] });
        expect(namedList.tools).toHaveLength(1);
        expect(namedList.tools[0]?.inputSchema).toBeDefined();

        // Normal click in auto mode MUST NOT auto-create a virtual display.
        yield* service.callTool({
          threadId,
          tool: "click",
          arguments: { pid: 500, element_token: "s1:2" },
        });
        expect(calls).toEqual([
          {
            tool: "click",
            args: { pid: 500, element_token: "s1:2", delivery_mode: "background" },
          },
        ]);

        // Explicit on-demand virtual display is tracked and automatically removed on thread cleanup.
        const created = yield* service.callTool({
          threadId,
          tool: "agent_display",
          arguments: { action: "create" },
        });
        expect(created.createdDisplayId).toBe(99);

        yield* service.cleanupThread(threadId);
        expect(closed).toBe(true);
        expect(calls.at(-1)).toEqual({
          tool: "agent_display",
          args: { action: "remove", display_id: 99 },
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            baseRuntimeLayer,
            ServerSettings.layerTest({ computerUseVirtualDisplayMode: "auto" }),
          ),
        ),
        Effect.scoped,
      ),
  );

  it.effect(
    "auto-creates a virtual display once in 'always' mode and destroys it on cleanupAll",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
        let alive = true;
        const fakeSession: ComputerMcpSession = {
          listTools: async () => [],
          callTool: async (tool, args) => {
            calls.push({ tool, args: { ...args } });
            if (tool === "agent_display" && args.action === "create") {
              return {
                tool,
                isError: false,
                content: [],
                structuredContent: { display_id: 101 },
              };
            }
            return { tool, isError: false, content: [{ type: "text", text: "ok" }] };
          },
          close: async () => {
            alive = false;
          },
          isAlive: () => alive,
        };

        const service = yield* makeWithHooks({
          detectBinary: () => Effect.succeed(readyStatus.binaryPath),
          probeDriver: () => Effect.succeed(readyStatus),
          openSession: () => Effect.succeed(fakeSession),
        });

        const threadId = ThreadId.make("thread:cua-always");
        const first = yield* service.callTool({
          threadId,
          tool: "launch_app",
          arguments: { bundle_id: "com.apple.calculator" },
        });
        expect(first.createdDisplayId).toBe(101);
        expect(calls.map((c) => c.tool)).toEqual(["agent_display", "launch_app"]);

        // Second call reuses the already-created display.
        yield* service.callTool({
          threadId,
          tool: "click",
          arguments: { pid: 50, element_token: "s1:1" },
        });
        expect(calls.filter((c) => c.tool === "agent_display")).toHaveLength(1);

        yield* service.cleanupAll;
        expect(calls.at(-1)).toEqual({
          tool: "agent_display",
          args: { action: "remove", display_id: 101 },
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            baseRuntimeLayer,
            ServerSettings.layerTest({ computerUseVirtualDisplayMode: "always" }),
          ),
        ),
        Effect.scoped,
      ),
  );

  it.effect("restarts daemon and retries once when contract version drift occurs", () =>
    Effect.gen(function* () {
      let restarts = 0;
      let sessionOpens = 0;
      const service = yield* makeWithHooks({
        detectBinary: () => Effect.succeed(readyStatus.binaryPath),
        probeDriver: () => Effect.succeed(readyStatus),
        restartDaemon: () =>
          Effect.sync(() => {
            restarts += 1;
          }),
        openSession: () =>
          Effect.sync(() => {
            sessionOpens += 1;
            const currentOpen = sessionOpens;
            let alive = true;
            return {
              listTools: async () => [],
              callTool: async (tool) => {
                if (currentOpen === 1) {
                  return {
                    tool,
                    isError: true,
                    content: [
                      {
                        type: "text",
                        text: "contract version 2026.01 does not match SDK version 2026.02",
                      },
                    ],
                  };
                }
                return { tool, isError: false, content: [{ type: "text", text: "recovered" }] };
              },
              close: async () => {
                alive = false;
              },
              isAlive: () => alive,
            } satisfies ComputerMcpSession;
          }),
      });

      const result = yield* service.callTool({
        threadId: ThreadId.make("thread:cua-drift"),
        tool: "list_windows",
        arguments: {},
      });
      expect(restarts).toBe(1);
      expect(sessionOpens).toBe(2);
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect(result.content[0]?.text).toBe("recovered");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          baseRuntimeLayer,
          ServerSettings.layerTest({ computerUseVirtualDisplayMode: "auto" }),
        ),
      ),
      Effect.scoped,
    ),
  );

  it.effect("exposes computer_list_tools and computer_call with image pass-through via MCP", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env:local"),
        capabilities: new Set(["computer"]),
        issuedAt: 1,
        requestNamespace: "req-1",
        thread: {
          threadId: ThreadId.make("thread:cua-mcp"),
          providerSessionId: "ps-1",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
      };
      const result = yield* mcp
        .callTool({
          name: "computer_call",
          arguments: { tool: "get_window_state", arguments: { pid: 10, window_id: 20 } },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, testMcpClient),
        );
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect(result.content.some((block) => block.type === "image")).toBe(true);
    }).pipe(
      Effect.provide(
        McpHttpServer.layerComputerToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(ComputerUseService)({
              callTool: () =>
                Effect.succeed({
                  tool: "get_window_state",
                  isError: false,
                  content: [
                    { type: "text", text: '{"tree_markdown":"[1] Button"}' },
                    {
                      type: "image",
                      mimeType: "image/png",
                      data: Buffer.from("fake-png-bytes").toString("base64"),
                    },
                  ],
                }),
            }),
          ),
        ),
      ),
    ),
  );
});
