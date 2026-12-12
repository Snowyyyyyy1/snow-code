// oxlint-disable effecttsgo/node-builtin-import -- the bridged streams arrive on a node:net private socket.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import type { IrohDirectSettings, IrohDirectStatus } from "@t3tools/contracts";
import { IrohNodeId, IrohRelay } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Ndjson from "effect/encoding/Ndjson";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { tagRelayRoute } from "../vpsRelay/relayRoute.ts";

/** Hands a stream the sidecar bridged from a QUIC peer to the app's own HTTP server. */
export class IrohDirectConnectionSink extends Context.Service<
  IrohDirectConnectionSink,
  { readonly accept: (socket: NodeNet.Socket) => void }
>()("t3/irohDirect/IrohDirect/IrohDirectConnectionSink") {}

export class IrohDirect extends Context.Service<
  IrohDirect,
  {
    /** Undefined while direct connections are off. */
    readonly status: Effect.Effect<IrohDirectStatus | undefined>;
    readonly statusChanges: Stream.Stream<IrohDirectStatus | undefined>;
  }
>()("t3/irohDirect/IrohDirect") {}

const SidecarEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready"), nodeId: IrohNodeId }),
  Schema.Struct({ type: Schema.Literal("relay"), url: Schema.String, connected: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
]);
const decodeSidecarEvent = Schema.decodeUnknownOption(SidecarEvent);

const encodeHostConfig = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      mode: Schema.Literal("host"),
      secretKeyFile: Schema.String,
      socketPath: Schema.String,
      relays: Schema.Array(IrohRelay),
    }),
  ),
);

/**
 * The status a session sees. The relay token admits clients to the relay; it is no key to this
 * host, whose bearer auth still applies, but read-only sessions such as guest links have no use
 * for a direct route, so only sessions that may operate the host get it.
 */
export const irohStatusForSession = (
  status: IrohDirectStatus,
  canOperate: boolean,
): IrohDirectStatus =>
  status.state !== "online" || canOperate
    ? status
    : {
        ...status,
        endpoint: {
          ...status.endpoint,
          relays: status.endpoint.relays.map(({ token: _token, ...relay }) => relay),
        },
      };

const restartDelay = (attempt: number): Duration.Duration =>
  Duration.millis(Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt - 1)));

const STABLE_RUN_MS = 60_000;

/** macOS caps a Unix socket path at 104 bytes. */
const MAX_SOCKET_PATH_BYTES = 100;

const sameSettings = (left: IrohDirectSettings, right: IrohDirectSettings) =>
  left.enabled === right.enabled &&
  left.relayUrl === right.relayUrl &&
  left.relayToken === right.relayToken &&
  left.relayAddress === right.relayAddress;

const irohRelays = (settings: IrohDirectSettings): ReadonlyArray<IrohRelay> => [
  {
    url: settings.relayUrl,
    ...(settings.relayToken === "" ? {} : { token: settings.relayToken }),
    ...(settings.relayAddress === "" ? {} : { addresses: [settings.relayAddress] }),
  },
];

/**
 * Listens where only this OS user can connect. Every connection on it is a stream a remote peer
 * opened, so it is tagged before the HTTP server sees it: no address check, header, or loopback
 * rule can mistake it for a client on this machine.
 */
const listenPrivately = (
  socketPath: string,
  sink: IrohDirectConnectionSink["Service"],
  platform: NodeJS.Platform,
) =>
  Effect.acquireRelease(
    Effect.callback<NodeNet.Server, Error>((resume) => {
      if (platform !== "win32") NodeFS.rmSync(socketPath, { force: true });
      const server = NodeNet.createServer((socket) => {
        tagRelayRoute(socket, { kind: "p2p", clientAddress: undefined, keyExchange: undefined });
        sink.accept(socket);
      });
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(socketPath, () => {
        if (platform !== "win32") NodeFS.chmodSync(socketPath, 0o600);
        resume(Effect.succeed(server));
      });
    }),
    (server) =>
      Effect.sync(() => {
        server.close();
        if (platform !== "win32") NodeFS.rmSync(socketPath, { force: true });
      }),
  );

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const sink = yield* IrohDirectConnectionSink;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const statusRef = yield* SubscriptionRef.make<IrohDirectStatus | undefined>(undefined);
  const setStatus = (status: IrohDirectStatus | undefined) =>
    SubscriptionRef.set(statusRef, status);
  const stateDirectory = path.join(config.stateDir, "iroh");
  // Direct peers are remote, so whatever keeps remote clients out keeps the endpoint off.
  const blockedBy = config.privateNetworkOnly
    ? ("private-network-only" as const)
    : ManagedLimits.allowsRemoteClients(policy)
      ? undefined
      : ("managed-policy" as const);

  const executableName = platform === "win32" ? "t3-iroh.exe" : "t3-iroh";
  const binaryCandidates = [
    environment.T3CODE_IROH_PATH,
    path.resolve(
      import.meta.dirname,
      "iroh",
      `${platform}-${yield* HostProcess.Architecture}`,
      executableName,
    ),
    path.resolve(import.meta.dirname, "iroh", executableName),
    path.resolve(import.meta.dirname, "../iroh", executableName),
    ...["../../../../native/iroh-direct", "../../../native/iroh-direct"].flatMap((crate) =>
      ["target/release", "target/debug"].map((output) =>
        path.resolve(import.meta.dirname, crate, output, executableName),
      ),
    ),
  ].filter((candidate): candidate is string => Boolean(candidate));
  const resolveBinary = Effect.gen(function* () {
    for (const candidate of binaryCandidates) {
      if (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        return candidate;
      }
    }
    return undefined;
  });

  const socketPath = () => {
    const suffix = NodeCrypto.randomBytes(6).toString("hex");
    if (platform === "win32") return `\\\\.\\pipe\\snw-iroh-${suffix}`;
    const preferred = path.join(stateDirectory, "http.sock");
    return Buffer.byteLength(preferred) <= MAX_SOCKET_PATH_BYTES
      ? preferred
      : path.join(NodeOS.tmpdir(), `snw-iroh-${suffix}.sock`);
  };

  const runSidecar = Effect.fn("IrohDirect.runSidecar")(function* (
    binary: string,
    sidecarConfig: string,
    relays: ReadonlyArray<IrohRelay>,
  ) {
    const handle = yield* Effect.acquireRelease(
      spawner.spawn(
        ChildProcess.make(binary, [], {
          stdin: { stream: "pipe", endOnDone: false },
          stdout: "pipe",
          stderr: "pipe",
          killSignal: "SIGTERM",
          forceKillAfter: Duration.seconds(2),
        }),
      ),
      (child) => child.kill().pipe(Effect.ignore),
    );
    yield* Stream.run(Stream.encodeText(Stream.make(`${sidecarConfig}\n`)), handle.stdin);
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => Effect.logDebug("t3-iroh", { line })),
      Effect.ignore,
      Effect.forkScoped,
    );
    let nodeId: IrohNodeId | undefined;
    const relayConnected = new Set<string>();
    const publish = () =>
      nodeId === undefined
        ? Effect.void
        : setStatus({
            state: "online",
            endpoint: { nodeId, relays: [...relays] },
            relayConnected: relayConnected.size > 0,
          });
    yield* handle.stdout.pipe(
      Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
      Stream.runForEach((value) => {
        const event = decodeSidecarEvent(value);
        if (event._tag === "None") return Effect.void;
        switch (event.value.type) {
          case "ready":
            nodeId = event.value.nodeId;
            return Effect.logInfo("Direct connections online", { nodeId }).pipe(
              Effect.andThen(publish()),
            );
          case "relay":
            if (event.value.connected) relayConnected.add(event.value.url);
            else relayConnected.delete(event.value.url);
            return publish();
          case "error":
            return Effect.logWarning("t3-iroh failed to start", { message: event.value.message });
        }
      }),
      Effect.ignore,
      Effect.forkScoped,
    );
    return yield* handle.exitCode;
  }, Effect.scoped);

  const run = Effect.fn("IrohDirect.run")(function* (iroh: IrohDirectSettings | "off" | "invalid") {
    if (iroh === "off" || iroh === "invalid") return yield* setStatus(undefined);
    if (blockedBy !== undefined) return yield* setStatus({ state: "blocked", blockedBy });
    const binary = yield* resolveBinary;
    if (binary === undefined) {
      yield* Effect.logWarning("t3-iroh was not found; direct connections stay off", {
        candidates: binaryCandidates,
      });
      return yield* setStatus({ state: "failed", problem: "binary-missing" });
    }
    yield* setStatus({ state: "starting" });
    yield* fileSystem.makeDirectory(stateDirectory, { recursive: true, mode: 0o700 });
    const listenPath = socketPath();
    yield* listenPrivately(listenPath, sink, platform);
    const relays = irohRelays(iroh);
    const sidecarConfig = yield* encodeHostConfig({
      mode: "host",
      secretKeyFile: path.join(stateDirectory, "secret.key"),
      socketPath: listenPath,
      relays,
    });
    let attempt = 0;
    while (true) {
      const startedAt = yield* Clock.currentTimeMillis;
      const exitCode = yield* runSidecar(binary, sidecarConfig, relays).pipe(
        Effect.catch((error) =>
          Effect.logWarning("t3-iroh could not run", { error }).pipe(Effect.as(-1)),
        ),
      );
      // A sidecar that ran a while before it died is a new failure, not a crash loop.
      const ranFor = (yield* Clock.currentTimeMillis) - startedAt;
      attempt = ranFor >= STABLE_RUN_MS ? 1 : attempt + 1;
      yield* setStatus({ state: "failed", problem: "start-failed" });
      yield* Effect.logWarning("t3-iroh exited; starting it again", { exitCode, attempt });
      yield* Effect.sleep(restartDelay(attempt));
    }
  }, Effect.scoped);

  const changes = yield* settings.subscribeChanges;
  yield* Stream.fromEffect(settings.getSettings).pipe(
    Stream.ignoreCause({ log: true }),
    Stream.concat(changes),
    Stream.mapEffect(({ irohDirect }) =>
      irohDirect.enabled
        ? Effect.succeed(irohDirect)
        : settings
            .withSettingsSnapshot(
              ({ irohDirect }) =>
                Effect.succeed(irohDirect.enabled ? irohDirect : ("off" as const)),
              { requireValidFile: true },
            )
            .pipe(Effect.orElseSucceed(() => "invalid" as const)),
    ),
    Stream.changesWith((previous, next) =>
      typeof previous === "string" || typeof next === "string"
        ? previous === next
        : sameSettings(previous, next),
    ),
    Stream.switchMap((iroh) => Stream.fromEffect(run(iroh))),
    Stream.runDrain,
    Effect.catchCause((cause) => Effect.logError("Direct connections stopped", { cause })),
    Effect.forkScoped,
  );

  return IrohDirect.of({
    status: SubscriptionRef.get(statusRef),
    statusChanges: SubscriptionRef.changes(statusRef).pipe(Stream.debounce("250 millis")),
  });
});

export const layer = Layer.effect(IrohDirect, make);
