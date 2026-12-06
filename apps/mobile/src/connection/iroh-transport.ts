import type { IrohDirectEndpoint } from "@t3tools/contracts";
import { IrohRelay } from "@t3tools/contracts";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { irohModule, type IrohModule } from "../native/irohModule";

const IDLE_STOP_SECONDS = 120;
const POLL_INTERVAL = Duration.millis(50);

const Started = Schema.Union([
  Schema.Struct({ id: Schema.Int, port: Schema.Int }),
  Schema.Struct({ error: Schema.String }),
]);
const decodeStarted = Schema.decodeUnknownOption(Schema.fromJsonString(Started));

const ForwarderState = Schema.Struct({ connected: Schema.Boolean, stopped: Schema.Boolean });
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(ForwarderState));

const encodeConfig = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      nodeId: Schema.String,
      relays: Schema.Array(IrohRelay),
      proxyUrl: Schema.optionalKey(Schema.String),
      idleStopSeconds: Schema.Int,
    }),
  ),
);

interface Forwarder {
  readonly id: number;
  readonly port: number;
}

const endpointKey = (endpoint: IrohDirectEndpoint) =>
  [endpoint.nodeId, ...endpoint.relays.map((relay) => `${relay.url} ${relay.token ?? ""}`)].join(
    "\n",
  );

// The native forwarder exits by itself after IDLE_STOP_SECONDS unused, and reports it as stopped.
export const makeIrohTransport = Effect.fn("MobileIroh.make")(function* (native: IrohModule) {
  const forwarders = new Map<string, Forwarder>();
  const startLock = yield* Semaphore.make(1);

  const readState = (forwarder: Forwarder) =>
    Option.getOrElse(decodeState(native.state(forwarder.id)), () => ({
      connected: false,
      stopped: true,
    }));

  const start = Effect.fn("MobileIroh.start")(function* (endpoint: IrohDirectEndpoint) {
    const proxyUrl = native.systemProxy();
    const config = encodeConfig({
      nodeId: endpoint.nodeId,
      relays: endpoint.relays,
      ...(proxyUrl === null ? {} : { proxyUrl }),
      idleStopSeconds: IDLE_STOP_SECONDS,
    });
    const answer = yield* Effect.tryPromise({
      try: () => native.start(config),
      catch: (cause) => JSON.stringify({ error: String(cause) }),
    }).pipe(Effect.catch(Effect.succeed));
    const started = decodeStarted(answer);
    if (Option.isNone(started) || "error" in started.value) {
      yield* Effect.logWarning("Direct route could not start", { answer });
      return Option.none<Forwarder>();
    }
    return Option.some(started.value);
  });

  const forwarderFor = (endpoint: IrohDirectEndpoint) =>
    startLock.withPermit(
      Effect.gen(function* () {
        const key = endpointKey(endpoint);
        const existing = forwarders.get(key);
        if (existing !== undefined && !readState(existing).stopped) return Option.some(existing);
        forwarders.delete(key);
        const started = yield* start(endpoint);
        if (Option.isSome(started)) forwarders.set(key, started.value);
        return started;
      }),
    );

  return ClientCapabilities.IrohTransport.of({
    open: Effect.fn("MobileIroh.open")(function* ({ endpoint, timeoutMs }) {
      const forwarder = yield* forwarderFor(endpoint);
      if (Option.isNone(forwarder)) return Option.none();
      const { id, port } = forwarder.value;
      if (!readState(forwarder.value).connected) native.warm(id);
      const settled = yield* Effect.gen(function* () {
        while (true) {
          const state = readState(forwarder.value);
          if (state.connected || state.stopped) return state;
          yield* Effect.sleep(POLL_INTERVAL);
        }
      }).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
      if (Option.isNone(settled) || !settled.value.connected) return Option.none();
      return Option.some(`http://127.0.0.1:${port}`);
    }),
  });
});

/** Present only when this build includes the iroh library; otherwise direct routes stay unused. */
export const layerIrohTransport =
  irohModule === null || !irohModule.isAvailable()
    ? Layer.empty
    : Layer.effect(ClientCapabilities.IrohTransport, makeIrohTransport(irohModule));
