// Direct (iroh) routes from this app to paired hosts. One t3-iroh sidecar per host endpoint
// listens on loopback and carries each connection to the host over QUIC. A sidecar starts only
// when the renderer asks for a route the host advertised, and stops by itself once unused.
import type { IrohDirectEndpoint } from "@t3tools/contracts";
import { irohEndpointKey, IrohRelay } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Ndjson from "effect/encoding/Ndjson";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { IROH_BINARY, resolveNativeBinaryPath } from "../backend/DesktopBackendConfiguration.ts";

const IDLE_STOP_SECONDS = 120;

const SidecarEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("listening"), port: Schema.Int }),
  Schema.Struct({ type: Schema.Literal("path"), direct: Schema.Boolean, rttMs: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("disconnected"), reason: Schema.String }),
  Schema.Struct({ type: Schema.Literal("stopped"), reason: Schema.String }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
]);
const decodeSidecarEvent = Schema.decodeUnknownOption(SidecarEvent);

const encodeConnectConfig = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      mode: Schema.Literal("connect"),
      nodeId: Schema.String,
      relays: Schema.Array(IrohRelay),
      idleStopSeconds: Schema.Int,
    }),
  ),
);

interface ForwarderState {
  readonly port: number | undefined;
  readonly connected: boolean;
  readonly stopped: boolean;
}

interface Forwarder {
  readonly state: SubscriptionRef.SubscriptionRef<ForwarderState>;
  readonly warm: Effect.Effect<void>;
}

export class DesktopIroh extends Context.Service<
  DesktopIroh,
  {
    /** The loopback URL of a forwarder whose QUIC connection is up, or null if not up in time. */
    readonly open: (input: {
      readonly endpoint: IrohDirectEndpoint;
      readonly timeoutMs: number;
    }) => Effect.Effect<string | null>;
  }
>()("@t3tools/desktop/iroh/DesktopIroh") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const binary = yield* resolveNativeBinaryPath(IROH_BINARY);
  const forwarders = new Map<string, Forwarder>();
  const spawnLock = yield* Semaphore.make(1);
  const scope = yield* Effect.scope;

  const runSidecar = Effect.fn("DesktopIroh.runSidecar")(function* (
    path: string,
    endpoint: IrohDirectEndpoint,
    state: SubscriptionRef.SubscriptionRef<ForwarderState>,
    commands: Queue.Queue<string>,
  ) {
    const handle = yield* Effect.acquireRelease(
      spawner.spawn(
        ChildProcess.make(path, [], {
          stdin: { stream: "pipe", endOnDone: false },
          stdout: "pipe",
          stderr: "pipe",
          killSignal: "SIGTERM",
          forceKillAfter: Duration.seconds(2),
        }),
      ),
      (child) => child.kill().pipe(Effect.ignore),
    );
    const config = yield* encodeConnectConfig({
      mode: "connect",
      nodeId: endpoint.nodeId,
      relays: endpoint.relays,
      idleStopSeconds: IDLE_STOP_SECONDS,
    });
    yield* Stream.make(config).pipe(
      Stream.concat(Stream.fromQueue(commands)),
      Stream.map((line) => `${line}\n`),
      Stream.encodeText,
      Stream.run(handle.stdin),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => Effect.logDebug("t3-iroh", { line })),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* handle.stdout.pipe(
      Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
      Stream.runForEach((value) => {
        const decoded = decodeSidecarEvent(value);
        if (Option.isNone(decoded)) return Effect.void;
        const event = decoded.value;
        switch (event.type) {
          case "listening":
            return SubscriptionRef.update(state, (current) => ({ ...current, port: event.port }));
          case "path":
            return Effect.logInfo("Direct route path", {
              nodeId: endpoint.nodeId,
              direct: event.direct,
              rttMs: event.rttMs,
            }).pipe(
              Effect.andThen(
                SubscriptionRef.update(state, (current) => ({ ...current, connected: true })),
              ),
            );
          case "disconnected":
            return Effect.logInfo("Direct route disconnected", {
              nodeId: endpoint.nodeId,
              reason: event.reason,
            }).pipe(
              Effect.andThen(
                SubscriptionRef.update(state, (current) => ({ ...current, connected: false })),
              ),
            );
          case "stopped":
            // The sidecar exits next, which drops this forwarder so the next open starts another.
            return event.reason === "idle"
              ? Effect.void
              : Effect.logWarning("Direct route forwarder stopped", {
                  nodeId: endpoint.nodeId,
                  reason: event.reason,
                });
          case "error":
            return Effect.logWarning("t3-iroh failed to start", { message: event.message });
        }
      }),
      Effect.ignore,
      Effect.forkScoped,
    );
    return yield* handle.exitCode;
  }, Effect.scoped);

  const start = Effect.fn("DesktopIroh.start")(function* (
    path: string,
    endpoint: IrohDirectEndpoint,
  ) {
    const key = irohEndpointKey(endpoint);
    const state = yield* SubscriptionRef.make<ForwarderState>({
      port: undefined,
      connected: false,
      stopped: false,
    });
    const commands = yield* Queue.unbounded<string>();
    const forwarder: Forwarder = { state, warm: Queue.offer(commands, "warm").pipe(Effect.asVoid) };
    forwarders.set(key, forwarder);
    yield* runSidecar(path, endpoint, state, commands).pipe(
      Effect.catch((error) => Effect.logWarning("t3-iroh could not run", { error })),
      Effect.ensuring(
        Effect.sync(() => {
          if (forwarders.get(key) === forwarder) forwarders.delete(key);
        }).pipe(
          Effect.andThen(
            SubscriptionRef.update(state, (current) => ({ ...current, stopped: true })),
          ),
        ),
      ),
      Effect.forkIn(scope),
    );
    return forwarder;
  });

  const forwarderFor = (endpoint: IrohDirectEndpoint) =>
    spawnLock.withPermit(
      Effect.suspend(() => {
        const existing = forwarders.get(irohEndpointKey(endpoint));
        if (existing !== undefined) return Effect.succeedSome(existing);
        return Option.match(binary, {
          onNone: () => Effect.succeed(Option.none<Forwarder>()),
          onSome: (path) => start(path, endpoint).pipe(Effect.asSome),
        });
      }),
    );

  return DesktopIroh.of({
    open: Effect.fn("DesktopIroh.open")(function* ({ endpoint, timeoutMs }) {
      const forwarder = yield* forwarderFor(endpoint);
      if (Option.isNone(forwarder)) return null;
      const { state, warm } = forwarder.value;
      if (!(yield* SubscriptionRef.get(state)).connected) yield* warm;
      const settled = yield* SubscriptionRef.changes(state).pipe(
        Stream.filter(
          (current) => current.stopped || (current.port !== undefined && current.connected),
        ),
        Stream.runHead,
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.map(Option.flatten),
      );
      if (Option.isNone(settled) || settled.value.stopped) return null;
      return `http://127.0.0.1:${settled.value.port}`;
    }),
  });
});

export const layer = Layer.effect(DesktopIroh, make);
