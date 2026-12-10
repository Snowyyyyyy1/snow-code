import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import { Connectivity } from "./connectivity.ts";
import type {
  ConnectionAttemptError,
  ConnectionAttemptStage,
  NetworkTransport,
  PreparedConnection,
} from "./model.ts";
import { ConnectionBlockedError, ConnectionTransientError } from "./model.ts";
import { isHostCredentialRefusal, mapRemoteEnvironmentError } from "./errors.ts";
import * as ConnectionResolver from "./resolver.ts";
import { trustHostKey } from "./hostKeyTrust.ts";
import { irohRouteBaseUrl } from "./iroh.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  relocationCandidate,
  routeEntry,
  routeHostKeyPin,
  routeHttpBaseUrl,
  routeKeepsItsHost,
  sendsTokenInClear,
  usableRoutes,
} from "./routes.ts";
import { issueRemoteWebSocketTicket } from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { isFakeIpHost } from "@t3tools/shared/hostClassification";

export type ConnectionDriverProgress =
  | {
      readonly stage: "preparing";
    }
  | {
      readonly stage: Exclude<ConnectionAttemptStage, "preparing">;
      readonly prepared: PreparedConnection;
      readonly session?: RpcSession.RpcSession;
    };

export interface RouteConnection {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
}

export interface EnvironmentConnectionLease extends RouteConnection {
  /** Saved routes whose host refused this device's credential before another route connected. */
  readonly refusedRouteIds: ReadonlyArray<string>;
}

export type RouteCheck = "answered" | "silent" | "unchecked";
/**
 * "unprepared" means the route answered its check but could not be prepared;
 * "refused" means its host refused this device's credential.
 */
export type RoutePreflight = "ready" | "refused" | "unprepared" | "silent" | "unchecked";

export type RouteOrder = "responsive" | "saved";

/**
 * "saved" waits for each route's check in saved order instead of giving direct
 * routes a shared head start, trading slower relay fallback for saved priority.
 */
export const ConnectionRouteOrder = Context.Reference<RouteOrder>(
  "@t3tools/client-runtime/connection/driver/ConnectionRouteOrder",
  { defaultValue: () => "responsive" },
);

const ROUTE_CHECK_TIMEOUT_MS = 2_500;
// Preferred direct routes share one head start, so a relay connection does not
// wait the full probe timeout for a LAN the device has already left. A route
// that misses it connects over relay, then upgrades with a second reconnect.
const ROUTE_CHECK_HEAD_START_MS = 500;

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      entry: ConnectionCatalogEntry,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>;
    /**
     * Connects over `route` alone, never another route, as a switch to that route needs: when it
     * fails, the session it would replace stays.
     */
    readonly connectRoute: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<RouteConnection, ConnectionAttemptError, Scope.Scope>;
    readonly preflight: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<RoutePreflight>;
    /** Asks the host behind a live session to answer a fresh request on the session's own origin. */
    readonly checkHost: (prepared: PreparedConnection) => Effect.Effect<RouteCheck>;
  }
>()("@t3tools/client-runtime/connection/driver/ConnectionDriver") {}

export const connectOverRoutes = Effect.fn("ConnectionDriver.connectOverRoutes")(function* <R>(
  entry: ConnectionCatalogEntry,
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheck>,
  connectRoute: (
    route: ConnectionRoute,
  ) => Effect.Effect<RouteConnection, ConnectionAttemptError, R | Scope.Scope>,
  routeOrder: RouteOrder = "responsive",
  networkTransport: NetworkTransport = "unknown",
) {
  const allRoutes = usableRoutes(entry);
  const nonLanRoutes =
    networkTransport === "cellular"
      ? allRoutes.filter((route) => connectionRouteKind(route) !== "lan")
      : allRoutes;
  const routes = nonLanRoutes.length > 0 ? nonLanRoutes : allRoutes;
  const attemptScope = yield* Scope.Scope;
  let transient: ConnectionAttemptError | undefined;
  // Kept when `transient` is set aside below, so a relay refusal never ends retries.
  let firstTransient: ConnectionAttemptError | undefined;
  let blocked: ConnectionAttemptError | undefined;
  let relayRefused: ConnectionAttemptError | undefined;
  const refusedRouteIds: Array<string> = [];
  // Each route gets its own scope so a half-open session closes before the next try.
  const attempt = Effect.fnUntraced(function* (route: ConnectionRoute) {
    const routeScope = yield* Scope.fork(attemptScope);
    const result = yield* connectRoute(route).pipe(
      Scope.provide(routeScope),
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(routeScope, exit))),
      Effect.result,
    );
    if (result._tag === "Failure") {
      if (result.failure._tag === "ConnectionTransientError") {
        transient ??= result.failure;
        firstTransient ??= result.failure;
      }
      // A T3 Connect refusal cannot explain why a direct route failed.
      else if (result.failure.hop === "relay" || result.failure.hop === "tunnel")
        relayRefused ??= result.failure;
      else blocked ??= result.failure;
      if (isHostCredentialRefusal(result.failure))
        refusedRouteIds.push(connectionRouteId(route.target));
    }
    return result;
  });
  if (routes.length === 1) {
    const result = yield* attempt(routes[0]!);
    if (result._tag === "Failure") return yield* result.failure;
    return { ...result.success, refusedRouteIds };
  }
  const checks = yield* Effect.forEach(routes, (route) => Effect.forkChild(checkRoute(route)));
  const headStart =
    routeOrder === "responsive"
      ? yield* Effect.forkChild(Effect.sleep(ROUTE_CHECK_HEAD_START_MS))
      : undefined;
  const silent: Array<{ readonly route: ConnectionRoute; readonly index: number }> = [];
  const stillSilent: typeof silent = [];
  for (const [index, route] of routes.entries()) {
    const checked = Fiber.join(checks[index]!);
    const check = yield* headStart === undefined
      ? checked
      : Effect.raceFirst(checked, Fiber.join(headStart).pipe(Effect.as<RouteCheck>("silent")));
    if (check === "silent") {
      (headStart === undefined ? stillSilent : silent).push({ route, index });
      continue;
    }
    const result = yield* attempt(route);
    if (result._tag === "Success") return { ...result.success, refusedRouteIds };
    // An incompatible server is the same server on every route.
    if (result.failure.reason === "unsupported") return yield* result.failure;
  }
  while (silent.length > 0) {
    const { candidate, position, check } = yield* Effect.raceAllFirst(
      silent.map((candidate, position) =>
        Fiber.join(checks[candidate.index]!).pipe(
          Effect.map((check) => ({ candidate, position, check })),
        ),
      ),
    );
    silent.splice(position, 1);
    if (check === "silent") {
      stillSilent.push(candidate);
      continue;
    }
    const result = yield* attempt(candidate.route);
    if (result._tag === "Success") return { ...result.success, refusedRouteIds };
    if (result.failure.reason === "unsupported") return yield* result.failure;
  }
  stillSilent.sort((left, right) => left.index - right.index);
  for (const { route } of stillSilent) {
    // A route still silent after its whole check can hold the attempt open far
    // longer than the check did. Once another route failed in a way that
    // retries, the retry reaches it sooner than waiting here would.
    if (transient !== undefined) break;
    const result = yield* attempt(route);
    if (result._tag === "Success") return { ...result.success, refusedRouteIds };
    if (result.failure.reason === "unsupported") return yield* result.failure;
    // A route that never answered cannot explain why a host that answered refused.
    if ((blocked ?? relayRefused) !== undefined) transient = undefined;
  }
  return yield* (
    transient ??
    blocked ??
    firstTransient ??
    relayRefused ??
    new ConnectionTransientError({
      reason: "endpoint-unavailable",
      ...translatableDetail(
        msg`${{ host: entry.target.label }} did not answer on any saved route.`,
      ),
    })
  );
});

export const preflightRoute = (
  check: Effect.Effect<RouteCheck>,
  prepare: Effect.Effect<unknown, ConnectionAttemptError>,
): Effect.Effect<RoutePreflight> =>
  check.pipe(
    Effect.filterOrElse(
      (check): check is Exclude<RouteCheck, "answered"> => check !== "answered",
      () =>
        prepare.pipe(
          Effect.as<RoutePreflight>("ready"),
          Effect.catch((error) =>
            Effect.succeed<RoutePreflight>(
              isHostCredentialRefusal(error) ? "refused" : "unprepared",
            ),
          ),
        ),
    ),
  );

/**
 * A route saved at a fake-IP address (198.18.0.0/15) reaches a proxy on this device, not the
 * host, so its network failure is named for the proxy rather than for Snow Code on the host.
 */
const namingFakeIpRoute =
  (route: ConnectionRoute) =>
  (error: ConnectionAttemptError): ConnectionAttemptError => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (
      httpBaseUrl === null ||
      !isFakeIpHost(new URL(httpBaseUrl).hostname) ||
      error._tag !== "ConnectionTransientError" ||
      !(error.reason === "network" || error.reason === "timeout" || error.reason === "transport")
    ) {
      return error;
    }
    return new ConnectionTransientError({
      reason: error.reason,
      detail: error.detail,
      ...(error.i18nMessage === undefined ? {} : { i18nMessage: error.i18nMessage }),
      ...(error.traceId === undefined ? {} : { traceId: error.traceId }),
      hop: "device",
      via: "direct",
      failureCause: "fake_ip",
    });
  };

/** @public */
export const make = Effect.gen(function* () {
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
  const routeOrder = yield* ConnectionRouteOrder;
  const connectivity = yield* Effect.serviceOption(Connectivity);
  const httpClient = yield* HttpClient.HttpClient;

  // The descriptor is public, so this sends no credential to whatever
  // answers at a saved LAN address on a different network.
  const checkDescriptor = (httpBaseUrl: string, environmentId: string, keepsItsHost: boolean) =>
    fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
    }).pipe(
      Effect.option,
      // The connect this check leads to skips its own read. Every answer, even a
      // failure, replaces what an older check remembered.
      Effect.tap((descriptor) =>
        remote.rememberCheckedDescriptor(httpBaseUrl, descriptor, keepsItsHost),
      ),
      Effect.map((descriptor): RouteCheck =>
        Option.exists(descriptor, (value) => value.environmentId === environmentId)
          ? "answered"
          : "silent",
      ),
      // A cached descriptor would answer for a host that cannot be reached.
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const checkRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) => {
    if (route.target._tag === "IrohConnectionTarget") {
      // Waits at most the warm timeout: an iroh route that is not up yet loses its head start.
      return irohRouteBaseUrl(route).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed<RouteCheck>("silent"),
            onSome: (httpBaseUrl) =>
              checkDescriptor(httpBaseUrl, entry.target.environmentId, false),
          }),
        ),
        Effect.withSpan("ConnectionDriver.checkRoute", {
          attributes: { "connection.target.kind": route.target._tag },
        }),
      );
    }
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheck>("unchecked");
    return trustHostKey(httpBaseUrl, routeHostKeyPin(route)).pipe(
      Effect.matchEffect({
        // The connect that follows reports why the key could not be checked.
        onFailure: () => Effect.succeed<RouteCheck>("unchecked"),
        onSuccess: () =>
          checkDescriptor(httpBaseUrl, entry.target.environmentId, routeKeepsItsHost(route)),
      }),
      Effect.withSpan("ConnectionDriver.checkRoute", {
        attributes: { "connection.target.kind": route.target._tag },
      }),
    );
  };

  const checkHost = (prepared: PreparedConnection) =>
    checkDescriptor(
      prepared.httpBaseUrl,
      prepared.environmentId,
      prepared.httpBaseUrl.startsWith("https:"),
    ).pipe(
      Effect.withSpan("ConnectionDriver.checkHost", {
        attributes: { "connection.target.kind": prepared.target._tag },
      }),
    );

  /**
   * A paired address that stopped answering, or now answers with another host key, while the same
   * host answers on the default port has moved, as a relay put behind a reverse proxy does. Its
   * credential is not sent to the new address, so the user pairs again there.
   */
  const namingMovedRoute = Effect.fnUntraced(function* (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
    error: ConnectionAttemptError,
  ) {
    const cannotReach =
      error._tag === "ConnectionTransientError"
        ? error.failureCause === undefined &&
          (error.reason === "network" || error.reason === "transport" || error.reason === "timeout")
        : error.failureCause === "host_key_mismatch" ||
          (error.reason === "unsupported" && routeHostKeyPin(route) !== undefined);
    const candidate = cannotReach ? relocationCandidate(entry, route) : null;
    if (candidate === null) return yield* error;
    const descriptor = yield* fetchRemoteEnvironmentDescriptor({
      httpBaseUrl: candidate,
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
    }).pipe(
      Effect.option,
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    if (!Option.exists(descriptor, (value) => value.environmentId === entry.target.environmentId)) {
      return yield* error;
    }
    const host = entry.target.label;
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      hop: "device",
      via: "direct",
      failureCause: "route_moved",
      relocatedHttpBaseUrl: candidate,
      ...translatableDetail(
        msg`${{ host }} no longer answers at its saved address. It answers at ${{ address: candidate }} now. Pair again there.`,
      ),
    });
  });

  const probeDirectBearerHandshakeFailure = (
    prepared: PreparedConnection,
    bearerToken: string,
    transportError: ConnectionAttemptError,
  ) =>
    // Direct-header WebSockets skip /api/auth/websocket-ticket on the happy path, so
    // an HTTP 401/403 upgrade rejection surfaces as a generic transport error until probed.
    issueRemoteWebSocketTicket({
      httpBaseUrl: prepared.httpBaseUrl,
      bearerToken,
      use: "rpc",
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
    }).pipe(
      Effect.mapError((error) =>
        mapRemoteEnvironmentError(
          error,
          prepared.target._tag === "SshConnectionTarget" ? "ssh" : "direct",
        ),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.matchEffect({
        onSuccess: () => Effect.fail(transportError),
        onFailure: (mapped) =>
          Effect.fail(
            mapped._tag === "ConnectionBlockedError" &&
              (mapped.reason === "authentication" || mapped.reason === "permission")
              ? mapped
              : transportError,
          ),
      }),
    );

  const openRoute = Effect.fnUntraced(
    function* (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    ) {
      yield* reportProgress({ stage: "preparing" });
      const prepared = yield* resolver.prepare(routeEntry(entry, route));
      const directBearerToken =
        prepared.socketHeaders !== undefined && prepared.httpAuthorization?._tag === "Bearer"
          ? prepared.httpAuthorization.token
          : undefined;
      const session = yield* Effect.gen(function* () {
        yield* reportProgress({ stage: "opening", prepared });
        const opened = yield* sessions.connect(prepared);
        yield* reportProgress({ stage: "synchronizing", prepared, session: opened });
        yield* opened.ready;
        return opened;
      }).pipe(
        Effect.catchIf(
          (error) =>
            directBearerToken !== undefined &&
            error._tag === "ConnectionTransientError" &&
            error.reason === "transport",
          (transportError) =>
            probeDirectBearerHandshakeFailure(prepared, directBearerToken!, transportError),
        ),
      );
      // The server closes a socket when its session expires, unless the same key renewed it.
      if (prepared.httpAuthorization?._tag === "Dpop") {
        yield* remote
          .renewDpopBeforeExpiry({
            expectedEnvironmentId: prepared.environmentId,
            expiresAtEpochMs: prepared.httpAuthorization.expiresAtEpochMs,
            ...(prepared.httpAuthorization.directConnection
              ? { directConnection: prepared.httpAuthorization.directConnection }
              : {}),
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not renew the connection's credential.", { error }),
            ),
            Effect.forkScoped,
          );
      }
      return { prepared, session } satisfies RouteConnection;
    },
    (effect, entry, route) =>
      effect.pipe(
        Effect.mapError(namingFakeIpRoute(route)),
        Effect.catch((error) => namingMovedRoute(entry, route, error)),
      ),
  );

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    const target = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
      "connection.route.count": connectionRoutes(entry).length,
    });
    yield* reportProgress({ stage: "preparing" });
    const transport =
      Option.isSome(connectivity) && connectivity.value.transport !== undefined
        ? yield* connectivity.value.transport
        : ("unknown" as const);
    return yield* connectOverRoutes(
      entry,
      (route) => checkRoute(entry, route),
      (route) => openRoute(entry, route, reportProgress),
      routeOrder,
      transport,
    );
  });

  const connectRoute = Effect.fn("ConnectionDriver.connectRoute")(function* (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
  ) {
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": entry.target.environmentId,
      "connection.target.kind": route.target._tag,
    });
    // The network can change between the preflight and this switch, so the route proves again
    // that it answers for this environment before any credential goes out.
    if (
      sendsTokenInClear(connectionRoutes(entry), route) ||
      (yield* checkRoute(entry, route)) === "silent"
    ) {
      return yield* new ConnectionTransientError({
        reason: "endpoint-unavailable",
        ...translatableDetail(
          msg`${{ host: entry.target.label }} did not answer on any saved route.`,
        ),
      });
    }
    return yield* openRoute(entry, route, () => Effect.void);
  });

  const preflight = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    preflightRoute(
      sendsTokenInClear(connectionRoutes(entry), route)
        ? Effect.succeed("silent" as const)
        : checkRoute(entry, route),
      resolver.prepare(routeEntry(entry, route)),
    ).pipe(Effect.withSpan("ConnectionDriver.preflight"));

  return ConnectionDriver.of({ connect, connectRoute, preflight, checkHost });
});

export const layer = Layer.effect(ConnectionDriver, make);
