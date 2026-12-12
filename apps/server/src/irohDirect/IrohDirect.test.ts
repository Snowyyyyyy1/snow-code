// oxlint-disable effecttsgo/node-builtin-import -- drives the sidecar's private socket and a stand-in sidecar script.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { IrohDirectStatus, ServerSettings as ServerSettingsValue } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { acceptsPrivateNetworkConnection } from "../startupAccess.ts";
import { relayRouteOf } from "../vpsRelay/relayRoute.ts";
import * as IrohDirect from "./IrohDirect.ts";

const NODE_ID = "ab".repeat(32);
const ON = {
  irohDirect: { enabled: true, relayUrl: "https://iroh.example.com", relayToken: "relay-token" },
};

/** Stands in for t3-iroh: records its config line and pid, reports ready, and runs until stdin closes. */
const makeSidecarDir = (behavior: "stay" | "crash-once" | "error" = "stay") => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-iroh-test-"));
  NodeFS.writeFileSync(
    NodePath.join(dir, "t3-iroh"),
    [
      "#!/bin/sh",
      "read -r line",
      `printf '%s' "$line" > "${dir}/config.json"`,
      `printf '%s' "$$" > "${dir}/pid"`,
      ...(behavior === "error"
        ? [`printf '{"type":"error","message":"no relay"}\\n'`, "exit 1"]
        : []),
      `printf '{"type":"ready","nodeId":"${NODE_ID}"}\\n'`,
      // The first run reports ready and then dies, as a crashed sidecar does.
      ...(behavior === "crash-once"
        ? [`if [ ! -e "${dir}/crashed" ]; then : > "${dir}/crashed"; sleep 0.6; exit 1; fi`]
        : []),
      "cat >/dev/null",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return dir;
};

const layerFor = (input: {
  readonly dir: string;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly privateNetworkOnly?: boolean;
  readonly policy?: Parameters<typeof ManagedPolicy.layerTest>[0];
  readonly accepted?: (socket: NodeNet.Socket) => void;
}) => {
  // The test settings never announce changes, so this one publishes the ones it applies.
  const settings = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const inner = yield* ServerSettings.ServerSettingsService;
      const changes = yield* PubSub.unbounded<ServerSettingsValue>();
      return {
        ...inner,
        updateSettings: (patch: Parameters<typeof inner.updateSettings>[0]) =>
          inner.updateSettings(patch).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
        subscribeChanges: Effect.succeed(Stream.fromPubSub(changes)),
      };
    }),
  ).pipe(Layer.provide(ServerSettings.layerTest(input.settings)));
  const config = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (value) => ({
      ...value,
      privateNetworkOnly: input.privateNetworkOnly === true,
    })),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-iroh-service-" })));
  return IrohDirect.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        config,
        settings,
        ManagedPolicy.layerTest(input.policy),
        Layer.succeed(IrohDirect.IrohDirectConnectionSink, {
          accept: input.accepted ?? ((socket) => socket.destroy()),
        }),
        Layer.succeed(HostProcess.Environment, {
          ...process.env,
          T3CODE_IROH_PATH: NodePath.join(input.dir, "t3-iroh"),
        }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
};

const nextStatus = (predicate: (status: IrohDirectStatus | undefined) => boolean) =>
  Effect.flatMap(IrohDirect.IrohDirect, (iroh) =>
    iroh.statusChanges.pipe(Stream.filter(predicate), Stream.runHead, Effect.timeout("10 seconds")),
  ).pipe(Effect.map(Option.getOrUndefined));

const sidecarConfig = (dir: string) =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "config.json"), "utf8")) as {
    readonly socketPath: string;
    readonly relays: ReadonlyArray<{ readonly url: string; readonly token?: string }>;
  };

const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const connect = (path: string) =>
  Effect.promise(
    () =>
      new Promise<NodeNet.Socket>((resolve, reject) => {
        const socket = NodeNet.connect(path, () => resolve(socket));
        socket.once("error", reject);
      }),
  );

it.live("starts no sidecar and opens no socket while direct connections are off", () => {
  const dir = makeSidecarDir();
  return Effect.gen(function* () {
    const iroh = yield* IrohDirect.IrohDirect;
    expect(yield* iroh.status).toBeUndefined();
    expect(NodeFS.existsSync(NodePath.join(dir, "config.json"))).toBe(false);
    // The service is live: it starts the sidecar only once someone turns the feature on.
    yield* (yield* ServerSettings.ServerSettingsService).updateSettings(ON);
    yield* nextStatus((value) => value?.state === "online");
    expect(NodeFS.existsSync(NodePath.join(dir, "config.json"))).toBe(true);
  }).pipe(Effect.provide(layerFor({ dir, settings: {} })));
});

it.live("serves a 0600 private socket whose peers are tagged p2p and never look local", () => {
  const dir = makeSidecarDir();
  const accepted: Array<NodeNet.Socket> = [];
  const arrived = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const status = yield* nextStatus((value) => value?.state === "online");
    expect(status).toMatchObject({
      state: "online",
      endpoint: {
        nodeId: NODE_ID,
        relays: [{ url: "https://iroh.example.com", token: "relay-token" }],
      },
    });
    const { socketPath } = sidecarConfig(dir);
    expect(NodeFS.statSync(socketPath).mode & 0o777).toBe(0o600);
    const client = yield* connect(socketPath);
    yield* Effect.addFinalizer(() => Effect.sync(() => client.destroy()));
    yield* Deferred.await(arrived);
    expect(accepted).toHaveLength(1);
    expect(relayRouteOf(accepted[0])?.kind).toBe("p2p");
    expect(acceptsPrivateNetworkConnection(accepted[0]!)).toBe(false);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerFor({
        dir,
        settings: ON,
        accepted: (socket) => {
          accepted.push(socket);
          Deferred.doneUnsafe(arrived, Effect.void);
        },
      }),
    ),
  );
});

it.live(
  "turning direct connections off stops the sidecar, removes the socket and clears the status",
  () => {
    const dir = makeSidecarDir();
    return Effect.gen(function* () {
      yield* nextStatus((value) => value?.state === "online");
      const { socketPath } = sidecarConfig(dir);
      const pid = Number(NodeFS.readFileSync(NodePath.join(dir, "pid"), "utf8"));
      expect(processAlive(pid)).toBe(true);

      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ irohDirect: { enabled: false } });
      yield* nextStatus((value) => value === undefined);

      expect(NodeFS.existsSync(socketPath)).toBe(false);
      expect(processAlive(pid)).toBe(false);
      expect(yield* (yield* IrohDirect.IrohDirect).status).toBeUndefined();
    }).pipe(Effect.provide(layerFor({ dir, settings: ON })));
  },
);

it.live("a private-network-only server blocks direct peers without starting the sidecar", () => {
  const dir = makeSidecarDir();
  return Effect.gen(function* () {
    expect(yield* nextStatus((value) => value !== undefined)).toEqual({
      state: "blocked",
      blockedBy: "private-network-only",
    });
    expect(NodeFS.existsSync(NodePath.join(dir, "config.json"))).toBe(false);
  }).pipe(Effect.provide(layerFor({ dir, settings: ON, privateNetworkOnly: true })));
});

it.live("a policy without remote clients blocks direct peers without starting the sidecar", () => {
  const dir = makeSidecarDir();
  return Effect.gen(function* () {
    expect(yield* nextStatus((value) => value !== undefined)).toEqual({
      state: "blocked",
      blockedBy: "managed-policy",
    });
    expect(NodeFS.existsSync(NodePath.join(dir, "config.json"))).toBe(false);
  }).pipe(
    Effect.provide(
      layerFor({
        dir,
        settings: ON,
        policy: {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { clients: ["desktop", "local-browser"] },
        },
      }),
    ),
  );
});

it("hands the relay token only to sessions that may operate the host", () => {
  const status: IrohDirectStatus = {
    state: "online",
    endpoint: {
      nodeId: NODE_ID as never,
      relays: [
        { url: "https://iroh.example.com", token: "relay-token", addresses: ["203.0.113.7"] },
      ],
    },
    relayConnected: true,
  };

  expect(IrohDirect.irohStatusForSession(status, true)).toEqual(status);
  expect(IrohDirect.irohStatusForSession(status, false)).toEqual({
    ...status,
    endpoint: {
      ...status.endpoint,
      relays: [{ url: "https://iroh.example.com", addresses: ["203.0.113.7"] }],
    },
  });
  expect(JSON.stringify(IrohDirect.irohStatusForSession(status, false))).not.toContain(
    "relay-token",
  );
});

it.live("starts the sidecar again after it crashes and reports the failure meanwhile", () => {
  const dir = makeSidecarDir("crash-once");
  return Effect.gen(function* () {
    yield* nextStatus((value) => value?.state === "online");
    expect(yield* nextStatus((value) => value?.state === "failed")).toEqual({
      state: "failed",
      problem: "start-failed",
    });
    expect(yield* nextStatus((value) => value?.state === "online")).toMatchObject({
      state: "online",
    });
    const pid = Number(NodeFS.readFileSync(NodePath.join(dir, "pid"), "utf8"));
    expect(processAlive(pid)).toBe(true);
  }).pipe(Effect.provide(layerFor({ dir, settings: ON })));
});

it.live("reports a sidecar that fails to start, without ever claiming to be online", () => {
  const dir = makeSidecarDir("error");
  return Effect.gen(function* () {
    expect(yield* nextStatus((value) => value?.state === "failed")).toEqual({
      state: "failed",
      problem: "start-failed",
    });
    expect((yield* (yield* IrohDirect.IrohDirect).status)?.state).not.toBe("online");
  }).pipe(Effect.provide(layerFor({ dir, settings: ON })));
});

it.live("settings changes in quick succession leave exactly the latest sidecar running", () => {
  const dir = makeSidecarDir();
  return Effect.gen(function* () {
    yield* nextStatus((value) => value?.state === "online");
    const firstPid = Number(NodeFS.readFileSync(NodePath.join(dir, "pid"), "utf8"));
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ irohDirect: { enabled: false } });
    yield* settings.updateSettings({
      irohDirect: { enabled: true, relayUrl: "https://second.example.com" },
    });
    yield* settings.updateSettings({
      irohDirect: { relayUrl: "https://third.example.com" },
    });

    const status = yield* nextStatus(
      (value) =>
        value?.state === "online" && value.endpoint.relays[0]?.url === "https://third.example.com",
    );
    expect(status).toBeDefined();
    const { socketPath, relays } = sidecarConfig(dir);
    expect(relays[0]?.url).toBe("https://third.example.com");
    expect(NodeFS.existsSync(socketPath)).toBe(true);
    expect(processAlive(firstPid)).toBe(false);
    const latestPid = Number(NodeFS.readFileSync(NodePath.join(dir, "pid"), "utf8"));
    expect(processAlive(latestPid)).toBe(true);
  }).pipe(Effect.provide(layerFor({ dir, settings: ON })));
});
