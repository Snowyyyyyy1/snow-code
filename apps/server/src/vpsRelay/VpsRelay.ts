// @effect-diagnostics nodeBuiltinImport:off - builds the host's node:tls secure context.
import type * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import {
  isVpsRelayCredential,
  type VpsRelayEndpoint,
  type VpsRelayLan,
  type VpsRelayProblem,
  type VpsRelaySettings,
  type VpsRelayStatus,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as WebhookDelivery from "../scheduledTasks/webhookDelivery.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { drainHeldHooksOnce, makeHeldHooksClient } from "./heldHooks.ts";
import { loadHostIdentity } from "./hostIdentity.ts";
import { watchNetwork } from "./networkWatch.ts";
import { listenPinnedLan } from "./pinnedLan.ts";
import { connectRelayLink } from "./relayLink.ts";
import { reconnectDelay } from "./relayLinkSupport.ts";
import { createRelayQuic } from "./relayQuic.ts";
import { resolveRelayQuicBinary } from "./relayQuicBinary.ts";
import { isLoopbackHost } from "../startupAccess.ts";

/** Held hooks poll on this cadence; a hooks-pending control message wakes the drain sooner. */
const HELD_HOOKS_DELAY = Duration.seconds(30);

/** Hands a relay connection, still before its TLS handshake, to the app's own HTTP server. */
export class VpsRelayConnectionSink extends Context.Service<
  VpsRelayConnectionSink,
  { readonly accept: (socket: NodeStream.Duplex) => void }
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
  left.secret === right.secret &&
  left.lanDirect === right.lanDirect;

/** Hosts share the relay listener's port: the relay splices their TLS bytes before termination. */
export const advertisedHttpBaseUrl = (relay: VpsRelaySettings): string => {
  const port = new URL(relay.endpoint).port;
  return `https://${relay.hostName}${port === "" ? "" : `:${port}`}/`;
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const webhookDelivery = yield* WebhookDelivery.WebhookDelivery;
  const sink = yield* VpsRelayConnectionSink;
  const sessions = yield* SessionStore.SessionStore;
  const directEndpoints = yield* DirectEndpoints.DirectEndpoints;
  const path = yield* Path.Path;
  const statusRef = yield* SubscriptionRef.make<VpsRelayStatus | undefined>(undefined);
  const setStatus = (status: VpsRelayStatus | undefined) => SubscriptionRef.set(statusRef, status);
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const identityDirectory = path.join(config.stateDir, "vps-relay");
  // A relay connection is remote, so a policy that keeps remote clients out keeps the relay off.
  // A `--lan` (private-network-only) listener does not: it limits who reaches the port, and the relay is
  // a separate entry the user turned on, as T3 Connect is beside `--lan`.
  const blockedBy = ManagedLimits.allowsRemoteClients(policy)
    ? undefined
    : ("managed-policy" as const);

  const revokeRelaySessions = sessions.listActive().pipe(
    Effect.flatMap((active) =>
      Effect.forEach(
        active.filter((session) => SessionStore.isRelaySession(session.sessionId)),
        (session) => sessions.revoke(session.sessionId),
        { discard: true },
      ),
    ),
    Effect.ignore({ log: true }),
    Effect.uninterruptible,
  );
  const run = Effect.fn("VpsRelay.run")(function* (relay: VpsRelaySettings | "off" | "invalid") {
    if (relay === "off") {
      yield* revokeRelaySessions;
      return yield* setStatus(undefined);
    }
    if (relay === "invalid") return yield* setStatus(undefined);
    if (blockedBy !== undefined) return yield* setStatus({ state: "blocked", blockedBy });
    if (!isVpsRelayCredential(relay.secret)) {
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
      httpBaseUrl: advertisedHttpBaseUrl(relay),
      hostKeyPin: identity.value.pin,
    };
    const secureContext = NodeTls.createSecureContext({
      key: identity.value.privateKeyPem,
      cert: identity.value.certificatePem,
      minVersion: "TLSv1.3",
    });
    // Clients outlive one control connection, but not the relay settings they came in under.
    const clients = new Set<NodeStream.Duplex>();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const socket of clients) socket.destroy();
      }),
    );
    const onClient = (socket: NodeStream.Duplex) => {
      clients.add(socket);
      socket.once("close", () => clients.delete(socket));
      sink.accept(socket);
    };
    // A loopback-only server still serves the LAN here, but only over this pinned TLS.
    const lan = relay.lanDirect
      ? yield* listenPinnedLan({
          host: isLoopbackHost(config.host) ? "0.0.0.0" : (config.host ?? "0.0.0.0"),
          preferredPort: config.port === 0 ? 0 : config.port + 1,
          secureContext,
          onClient,
        }).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("Could not open the pinned LAN listener", { error }),
          ),
          Effect.option,
        )
      : Option.none();
    if (Option.isSome(lan)) {
      yield* Effect.acquireRelease(
        directEndpoints.setPinnedLan({ ...lan.value, hostKeyPin: endpoint.hostKeyPin }),
        () => directEndpoints.setPinnedLan(undefined),
      );
    }
    const lanStatus: { readonly lan?: VpsRelayLan } = !relay.lanDirect
      ? {}
      : Option.match(lan, {
          onNone: () => ({ lan: { state: "failed" } }),
          onSome: ({ port }) => ({ lan: { state: "listening", port } }),
        });

    // Held webhooks drain in delivery order: each is acked only after a definitive local
    // outcome, so a restart or a lost ack redelivers and the dedupe keys absorb it. The fiber
    // dies with this settings generation; the sliding wake coalesces hooks-pending bursts.
    const hookWakes = yield* Queue.sliding<void>(1);
    const hookClient = makeHeldHooksClient({ endpoint: relay.endpoint, secret: relay.secret });
    yield* Effect.gen(function* () {
      while (true) {
        const drained = yield* drainHeldHooksOnce({
          client: hookClient,
          deliver: webhookDelivery.deliver,
        });
        if (drained._tag === "retry" && drained.reason === "relay") {
          yield* Effect.logWarning("Could not reach the VPS relay's held webhooks", {
            operation: drained.error.operation,
            problem: drained.error.problem,
          });
        }
        yield* Effect.race(Queue.take(hookWakes), Effect.sleep(HELD_HOOKS_DELAY));
      }
    }).pipe(Effect.forkScoped);

    // Node reports neither a network switch nor a wake, so a poll does. Both links act on it at
    // once instead of waiting for their keepalives and backoff.
    const network = yield* Effect.acquireRelease(
      Effect.sync(() => watchNetwork()),
      (watch) => Effect.sync(watch.stop),
    );
    network.subscribe((change) =>
      runSync(Effect.logInfo("The network changed; checking the VPS relay links", change)),
    );
    const nextNetworkChange = Effect.callback<void>((resume) => {
      const unsubscribe = network.subscribe(() => resume(Effect.void));
      return Effect.sync(unsubscribe);
    });

    // QUIC runs beside the TCP link and never replaces it: the relay routes a client over QUIC only
    // while this host holds a live QUIC connection, and every other client takes the TCP link.
    let quicActive = false;
    let pool:
      | {
          readonly poolSize: number;
          readonly transport: "mux" | "pool";
          readonly problem?: VpsRelayProblem;
        }
      | undefined;
    // A late report from this generation must not overwrite the next one's status.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        pool = undefined;
      }),
    );
    const publishConnected = () => {
      if (pool === undefined) return;
      runSync(
        setStatus({
          state: "connected",
          endpoint,
          poolSize: pool.poolSize,
          ...lanStatus,
          transport: pool.transport,
          ...(quicActive ? { quic: true } : {}),
          ...(pool.problem === undefined ? {} : { problem: pool.problem }),
        }),
      );
    };
    // The relay's own answer turns QUIC on: a host with the sidecar follows the offer and a host
    // without it stays on TCP, so no setting exists. The offer cannot fail the TCP link.
    const binary = yield* resolveRelayQuicBinary();
    const quic = Option.match(binary, {
      onNone: () => undefined,
      onSome: (executable) =>
        createRelayQuic({
          binary: executable,
          relay,
          secureContext,
          onClient,
          onActiveChange: (active) => {
            quicActive = active;
            publishConnected();
          },
          log: (message, fields) => runSync(Effect.logDebug(message, fields)),
          warn: (message, fields) => runSync(Effect.logWarning(message, fields)),
          networkChanges: network.subscribe,
        }),
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => quic?.close()));

    yield* setStatus({ state: "connecting", endpoint, ...lanStatus });
    let attempt = 0;
    while (true) {
      const startedAt = yield* Clock.monotonicTimeNanos;
      const generationAtDial = network.generation();
      const disconnected = yield* Effect.flip(
        connectRelayLink({
          relay,
          secureContext,
          networkChanges: network.subscribe,
          onClient,
          onHooksPending: () => Queue.offerUnsafe(hookWakes, undefined),
          onQuicOffer: (offered) => quic?.offer(offered),
          onPoolChange: (poolSize, problem, transport) => {
            pool = { poolSize, transport, ...(problem === undefined ? {} : { problem }) };
            publishConnected();
          },
        }),
      );
      pool = undefined;
      const elapsed = (yield* Clock.monotonicTimeNanos) - startedAt;
      // Failures before a network change say nothing about the new network: start over at once.
      const networkChanged = network.generation() !== generationAtDial;
      attempt = networkChanged
        ? 0
        : disconnected.connected && elapsed >= 30_000_000_000n
          ? 1
          : attempt + 1;
      const { problem } = disconnected;
      yield* setStatus({ state: "connecting", endpoint, problem, ...lanStatus });
      yield* Effect.logWarning("The VPS relay connection closed; dialing again", {
        problem,
        attempt,
        networkChanged,
      });
      if (networkChanged) continue;
      const woken = yield* Effect.race(
        Effect.as(Effect.sleep(reconnectDelay(attempt)), false),
        Effect.as(nextNetworkChange, true),
      );
      if (woken) attempt = 0;
    }
  }, Effect.scoped);

  const changes = yield* settings.subscribeChanges;
  yield* Stream.fromEffect(settings.getSettings).pipe(
    Stream.ignoreCause({ log: true }),
    Stream.concat(changes),
    Stream.mapEffect(({ vpsRelay }) =>
      vpsRelay.enabled
        ? Effect.succeed(vpsRelay)
        : settings
            .withSettingsSnapshot(
              ({ vpsRelay }) => Effect.succeed(vpsRelay.enabled ? vpsRelay : ("off" as const)),
              { requireValidFile: true },
            )
            .pipe(Effect.orElseSucceed(() => "invalid" as const)),
    ),
    Stream.changesWith((previous, next) =>
      typeof previous === "string" || typeof next === "string"
        ? previous === next
        : sameRelay(previous, next),
    ),
    Stream.switchMap((relay) => Stream.fromEffect(run(relay))),
    Stream.runDrain,
    Effect.catchCause((cause) => Effect.logError("The VPS relay stopped", { cause })),
    Effect.forkScoped,
  );

  return VpsRelay.of({
    status: SubscriptionRef.get(statusRef),
    statusChanges: SubscriptionRef.changes(statusRef).pipe(Stream.debounce("250 millis")),
  });
});

export const layer = Layer.effect(VpsRelay, make);
