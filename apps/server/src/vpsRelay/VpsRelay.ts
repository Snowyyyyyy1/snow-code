// @effect-diagnostics nodeBuiltinImport:off - builds the host's node:tls secure context.
import * as NodeTls from "node:tls";

import type {
  ServerSettings,
  VpsRelayEndpoint,
  VpsRelaySettings,
  VpsRelayStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { loadHostIdentity } from "./hostIdentity.ts";
import { connectRelayLink, POOL_SIZE, reconnectDelay } from "./relayLink.ts";

/** Hands a relay connection, still before its TLS handshake, to the app's own HTTP server. */
export class VpsRelayConnectionSink extends Context.Service<
  VpsRelayConnectionSink,
  { readonly accept: (socket: NodeTls.TLSSocket) => void }
>()("t3/vpsRelay/VpsRelay/VpsRelayConnectionSink") {}

export class VpsRelay extends Context.Service<
  VpsRelay,
  {
    /** Undefined while the relay is off. */
    readonly status: Effect.Effect<VpsRelayStatus | undefined>;
    readonly statusChanges: Stream.Stream<VpsRelayStatus | undefined>;
  }
>()("t3/vpsRelay/VpsRelay") {}

const sameRelay = (left: VpsRelaySettings, right: VpsRelaySettings) =>
  left.enabled === right.enabled &&
  left.endpoint === right.endpoint &&
  left.hostName === right.hostName &&
  left.secret === right.secret;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const sink = yield* VpsRelayConnectionSink;
  const path = yield* Path.Path;
  const statusRef = yield* SubscriptionRef.make<VpsRelayStatus | undefined>(undefined);
  const setStatus = (status: VpsRelayStatus | undefined) => SubscriptionRef.set(statusRef, status);
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const identityDirectory = path.join(config.stateDir, "vps-relay");
  // A relay connection is remote, so whatever keeps remote clients out keeps the relay off.
  const blockedBy = config.privateNetworkOnly
    ? ("private-network-only" as const)
    : ManagedLimits.allowsRemoteClients(policy)
      ? undefined
      : ("managed-policy" as const);

  const run = Effect.fn("VpsRelay.run")(function* (relay: VpsRelaySettings) {
    if (!relay.enabled) return yield* setStatus(undefined);
    if (blockedBy !== undefined) return yield* setStatus({ state: "blocked", blockedBy });
    if (relay.secret === "") {
      return yield* setStatus({ state: "failed", problem: "missing-secret" });
    }
    const identity = yield* loadHostIdentity(identityDirectory, relay.hostName).pipe(
      Effect.tapError((error) => Effect.logError("Could not load the relay host key", { error })),
      Effect.option,
    );
    if (Option.isNone(identity)) {
      return yield* setStatus({ state: "failed", problem: "host-key" });
    }
    const endpoint: VpsRelayEndpoint = {
      httpBaseUrl: `https://${relay.hostName}/`,
      hostKeyPin: identity.value.pin,
    };
    const secureContext = NodeTls.createSecureContext({
      key: identity.value.privateKeyPem,
      cert: identity.value.certificatePem,
      minVersion: "TLSv1.3",
    });
    // Clients outlive one control connection, but not the relay settings they came in under.
    const clients = new Set<NodeTls.TLSSocket>();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const socket of clients) socket.destroy();
      }),
    );
    const onClient = (socket: NodeTls.TLSSocket) => {
      clients.add(socket);
      socket.once("close", () => clients.delete(socket));
      sink.accept(socket);
    };
    const onConnected = () =>
      runSync(setStatus({ state: "connected", endpoint, poolSize: POOL_SIZE }));

    yield* setStatus({ state: "connecting", endpoint });
    let attempt = 0;
    while (true) {
      const disconnected = yield* Effect.flip(
        connectRelayLink({ relay, secureContext, onConnected, onClient }),
      );
      attempt = disconnected.connected ? 1 : attempt + 1;
      const { problem } = disconnected;
      yield* setStatus({ state: "connecting", endpoint, problem });
      yield* Effect.logWarning("The VPS relay connection closed; dialing again", {
        problem,
        attempt,
      });
      yield* Effect.sleep(reconnectDelay(attempt));
    }
  }, Effect.scoped);

  const changes = yield* settings.subscribeChanges;
  yield* Stream.fromEffect(settings.getSettings).pipe(
    Stream.concat(changes),
    Stream.map((current: ServerSettings) => current.vpsRelay),
    Stream.changesWith(sameRelay),
    Stream.switchMap((relay) => Stream.fromEffect(run(relay))),
    Stream.runDrain,
    Effect.catchCause((cause) => Effect.logError("The VPS relay stopped", { cause })),
    Effect.forkScoped,
  );

  return VpsRelay.of({
    status: SubscriptionRef.get(statusRef),
    statusChanges: SubscriptionRef.changes(statusRef),
  });
});

export const layer = Layer.effect(VpsRelay, make);
