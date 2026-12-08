import {
  ConnectionBlockedError,
  ConnectionTransientError,
  Connectivity,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import { ClientCapabilities, PlatformConnectionSource } from "@t3tools/client-runtime/platform";
import { managedRelayAccountChanges, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import type { NetworkPath } from "app-t3platform";

import { m as mNow } from "../i18n/messages.ts";
import {
  currentAppState,
  currentNetworkPath,
  lastBackgroundDurationMs,
  onAppStateChange,
  onNetworkPathChange,
} from "../platform/deviceSignals.ts";
import { HostKeyMismatchError, trustPinnedHost } from "../platform/hostKeyTransport.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { resolveNitroApplicationActiveWakeup } from "./appStateWakeups.ts";
import * as EnvironmentCache from "./cache.ts";

const unsupported = (feature: string) =>
  new ConnectionBlockedError({
    reason: "unsupported",
    detail: `${feature} environments are only available in the desktop app.`,
  });

const CLERK_TOKEN_TIMEOUT = "15 seconds";
const isHostKeyMismatch = Schema.is(HostKeyMismatchError);

const networkStatus = (path: NetworkPath) =>
  path.status === "online" || path.status === "offline" ? path.status : "unknown";

const networkTransport = (path: NetworkPath) =>
  path.kind === "cellular" || path.kind === "wifi" || path.kind === "ethernet"
    ? path.kind
    : ("unknown" as const);

const layerConnectivity = Connectivity.layer({
  status: Effect.sync(() => networkStatus(currentNetworkPath())),
  transport: Effect.sync(() => networkTransport(currentNetworkPath())),
  changes: Stream.callback((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const offer = () => Queue.offerUnsafe(queue, networkStatus(currentNetworkPath()));
        const stopNetwork = onNetworkPathChange(offer);
        const stopAppState = onAppStateChange((state) => {
          if (state === "active") offer();
        });
        return () => {
          stopNetwork();
          stopAppState();
        };
      }),
      (stop) => Effect.sync(stop),
    ).pipe(Effect.asVoid),
  ),
});

/** Wake on interface and network moves too; online/offline alone misses Wi-Fi to cellular or to another Wi-Fi. */
const networkPathChanges = Stream.callback<"network-changed">((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let previous = currentNetworkPath();
      return onNetworkPathChange((path) => {
        if (
          path.status === "online" &&
          previous.status === "online" &&
          (path.kind !== previous.kind || path.network !== previous.network)
        ) {
          Queue.offerUnsafe(queue, "network-changed");
        }
        previous = path;
      });
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.asVoid),
);

const applicationActiveChanges = Stream.callback<
  "application-active-probe" | "application-active-long"
>((queue) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      let backgroundedAtMs = currentAppState() === "background" ? nowMs : null;
      return onAppStateChange((state) => {
        if (state === "background") {
          backgroundedAtMs = Date.now();
          return;
        }
        if (state !== "active") return;
        const wakeup = resolveNitroApplicationActiveWakeup({
          nativeBackgroundDurationMs: lastBackgroundDurationMs(),
          fallbackBackgroundedAtMs: backgroundedAtMs,
          nowMs: Date.now(),
        });
        backgroundedAtMs = null;
        if (wakeup !== null) Queue.offerUnsafe(queue, wakeup);
      });
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.asVoid),
);

const layerWakeups = Wakeups.layer({
  foreground: Effect.sync(() => currentAppState() !== "background"),
  changes: Stream.mergeAll(
    [
      applicationActiveChanges,
      networkPathChanges,
      managedRelayAccountChanges(appAtomRegistry).pipe(
        Stream.map(() => "credentials-changed" as const),
      ),
    ],
    { concurrency: "unbounded" },
  ),
});

const layerCapabilities = Layer.succeedContext(
  Context.make(
    ClientCapabilities.CloudSession,
    ClientCapabilities.CloudSession.of({
      // Authorization compares sessions by reference, so this must return the atom's own object.
      identity: Effect.sync(() =>
        Option.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)),
      ),
      clerkToken: Effect.gen(function* () {
        const session = appAtomRegistry.get(managedRelaySessionAtom);
        if (session === null) {
          return yield* new ConnectionBlockedError({
            reason: "authentication",
            detail: mNow(msg`Sign in to ${{ product: "T3 Connect" }} to connect this environment.`),
          });
        }
        const token = yield* session.readClerkToken().pipe(
          Effect.mapError(
            (error) => new ConnectionTransientError({ reason: "network", detail: error.message }),
          ),
          Effect.timeoutOrElse({
            duration: CLERK_TOKEN_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new ConnectionTransientError({
                  reason: "timeout",
                  detail: mNow(msg`The ${{ product: "T3 Connect" }} session is unavailable.`),
                }),
              ),
          }),
        );
        if (token === null) {
          return yield* new ConnectionBlockedError({
            reason: "authentication",
            detail: mNow(msg`The ${{ product: "T3 Connect" }} session is unavailable.`),
          });
        }
        return token;
      }),
    }),
  ).pipe(
    Context.add(
      ClientCapabilities.PrimaryEnvironmentAuth,
      ClientCapabilities.PrimaryEnvironmentAuth.of({ bearerToken: Effect.succeedNone }),
    ),
    Context.add(
      ClientCapabilities.HostKeyPinTrust,
      ClientCapabilities.HostKeyPinTrust.of({
        pinsEachPort: true,
        // A changed key blocks the connection with a re-pair prompt; the supervisor does not retry it.
        trust: Effect.fn("ClientCapabilities.HostKeyPinTrust.trust")(({ origin, hostKeyPin }) =>
          Effect.tryPromise({
            try: () => trustPinnedHost(origin, hostKeyPin),
            catch: (error) =>
              isHostKeyMismatch(error)
                ? new ConnectionBlockedError({
                    reason: "configuration",
                    hop: "device",
                    failureCause: "host_key_mismatch",
                    detail: mNow(
                      msg("The host key changed. Pair this environment again with a new link."),
                    ),
                  })
                : new ConnectionTransientError({
                    reason: "network",
                    hop: "device",
                    detail: mNow(msg("This app could not start host key verification.")),
                  }),
          }),
        ),
      }),
    ),
    Context.add(
      ClientCapabilities.RelayDeviceIdentity,
      ClientCapabilities.RelayDeviceIdentity.of({ deviceId: Effect.succeedNone }),
    ),
    Context.add(
      ClientCapabilities.ClientPresentation,
      ClientCapabilities.ClientPresentation.of({
        metadata: {
          // oxlint-disable-next-line t3code/no-untranslated-copy -- product name, stored by the server
          label: "Snow Code Nitro",
          deviceType: "mobile",
          os: Platform.OS === "android" ? "Android" : "iOS",
          surface: "mobile",
        },
      }),
    ),
    Context.add(
      ClientCapabilities.SshEnvironmentGateway,
      ClientCapabilities.SshEnvironmentGateway.of({
        provision: Effect.fn("ClientCapabilities.SshEnvironmentGateway.provision")(() =>
          Effect.fail(unsupported("SSH")),
        ),
        prepare: Effect.fn("ClientCapabilities.SshEnvironmentGateway.prepare")(() =>
          Effect.fail(unsupported("SSH")),
        ),
        disconnect: Effect.fn("ClientCapabilities.SshEnvironmentGateway.disconnect")(
          () => Effect.void,
        ),
      }),
    ),
  ),
);

const layerPlatformConnectionSource = Layer.succeed(
  PlatformConnectionSource.PlatformConnectionSource,
  PlatformConnectionSource.PlatformConnectionSource.of({ registrations: Stream.empty }),
);

export const layer = Layer.mergeAll(
  layerConnectivity,
  layerWakeups,
  layerCapabilities,
  layerPlatformConnectionSource,
  EnvironmentCache.layer,
  EnvironmentCache.queryStoreLayer,
);
