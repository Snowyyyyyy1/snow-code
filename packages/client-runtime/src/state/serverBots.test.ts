import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  BotId,
  EnvironmentId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type BotImportInput,
  type ServerConfig,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, PrimaryConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { runAtomCommand } from "./runtime.ts";
import { createServerEnvironmentAtoms } from "./server.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);
const grant = (scope: AuthEnvironmentScope): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [scope],
  permissions: [scope],
});

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-bots"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const INPUT: BotImportInput = {
  botId: BotId.make("5d0c2a8e-1f3b-4c6d-9e7f-0a1b2c3d4e5f"),
  path: "/home/me/cindy/teammates/scout",
};

const makeHarness = Effect.gen(function* () {
  const requests: Array<{ readonly tag: string; readonly input: unknown }> = [];
  const answer = (tag: string) => (input: unknown) =>
    Effect.sync(() => {
      requests.push({ tag, input });
      return { imported: [{ source: "SOUL.md", target: "persona" }], skipped: [] };
    });
  const client = {
    [WS_METHODS.botsImportCindy]: answer(WS_METHODS.botsImportCindy),
    [WS_METHODS.botsImportNowledge]: answer(WS_METHODS.botsImportNowledge),
  } as unknown as WsRpcProtocolClient;
  const session = {
    client,
    initialConfig: Effect.succeed({} as ServerConfig),
    subscribeServerConfig: () => Stream.never,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  } as unknown as RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const environments = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.merge(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
      Layer.succeed(
        Persistence.EnvironmentCacheStore,
        {} as Persistence.EnvironmentCacheStore["Service"],
      ),
    ),
  );
  const configAtom = Atom.make<ServerConfig | null>(null);
  const atoms = createServerEnvironmentAtoms(runtime, { initialConfigValueAtom: () => configAtom });
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  registry.mount(sessions(TARGET.environmentId));
  return { atoms, registry, requests };
});

describe("bot imports", () => {
  it.effect.each([
    { command: "importCindyBot", tag: WS_METHODS.botsImportCindy },
    { command: "importNowledgeBot", tag: WS_METHODS.botsImportNowledge },
  ] as const)("$command sends its path only with the settings grant", ({ command, tag }) =>
    Effect.gen(function* () {
      const { atoms, registry, requests } = yield* makeHarness;
      const importBot = atoms[command];
      const environmentId = TARGET.environmentId;

      registry.set(
        sessions(environmentId),
        AsyncResult.success(grant(AuthOrchestrationOperateScope)),
      );
      expect(registry.get(importBot.permissionAtom(environmentId))).toBe(false);

      registry.set(sessions(environmentId), AsyncResult.success(grant(AuthSettingsWriteScope)));
      expect(registry.get(importBot.permissionAtom(environmentId))).toBe(true);
      const result = yield* Effect.promise(() =>
        runAtomCommand(registry, importBot, { environmentId, input: INPUT }),
      );
      expect(result).toMatchObject({
        _tag: "Success",
        value: { imported: [{ source: "SOUL.md", target: "persona" }], skipped: [] },
      });
      expect(requests).toEqual([{ tag, input: INPUT }]);
    }).pipe(Effect.scoped),
  );

  it.effect("group chat changes take the settings grant", () =>
    Effect.gen(function* () {
      const { atoms, registry } = yield* makeHarness;
      const environmentId = TARGET.environmentId;
      const commands = [atoms.createBotGroup, atoms.updateBotGroup, atoms.deleteBotGroup];
      registry.set(
        sessions(environmentId),
        AsyncResult.success(grant(AuthOrchestrationOperateScope)),
      );
      expect(
        commands.map((command) => registry.get(command.permissionAtom(environmentId))),
      ).toEqual([false, false, false]);
      registry.set(sessions(environmentId), AsyncResult.success(grant(AuthSettingsWriteScope)));
      expect(
        commands.map((command) => registry.get(command.permissionAtom(environmentId))),
      ).toEqual([true, true, true]);
    }).pipe(Effect.scoped),
  );
});
