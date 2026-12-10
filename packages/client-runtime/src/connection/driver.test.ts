import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import * as RpcSession from "../rpc/session.ts";
import { BearerConnectionProfile } from "./catalog.ts";
import * as ConnectionResolver from "./resolver.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  RelayConnectionTarget,
  SshConnectionTarget,
  type PreparedConnection,
} from "./model.ts";

const LAN_TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  connectionId: "lan",
});
const LAN_ENTRY: ConnectionCatalogEntry = {
  target: LAN_TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LAN_TARGET.connectionId,
      environmentId: LAN_TARGET.environmentId,
      label: LAN_TARGET.label,
      httpBaseUrl: "https://192.168.1.10:3774/",
      wsBaseUrl: "wss://192.168.1.10:3774/",
    }),
  ),
  enabled: true,
};

/** The real driver, with a host at the LAN address that names `environmentId` in its descriptor. */
const realDriver = (environmentId: string, prepared: Array<string>) =>
  ConnectionDriver.layer.pipe(
    Layer.provide([
      layerRemoteHttpClient((input) =>
        Promise.resolve(
          String(input).endsWith("/.well-known/t3/environment")
            ? Response.json({
                environmentId,
                label: "Test environment",
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.0.0-test",
                capabilities: { repositoryIdentity: true },
              })
            : new Response(null, { status: 404 }),
        ),
      ),
      Layer.mock(ConnectionResolver.ConnectionResolver)({
        prepare: (entry) => {
          prepared.push(entry.target._tag);
          return Effect.fail(
            new ConnectionTransientError({ reason: "network", detail: "stop after prepare" }),
          );
        },
      }),
      Layer.mock(RpcSession.RpcSessionFactory)({}),
      Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
        rememberCheckedDescriptor: () => Effect.void,
      }),
    ]),
  );

const sshTarget = (connectionId: string) =>
  new SshConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Test environment",
    connectionId,
  });

const ENTRY: ConnectionCatalogEntry = {
  target: sshTarget("ssh-first"),
  profile: Option.none(),
  enabled: true,
  alternateRoutes: [{ target: sshTarget("ssh-second"), profile: Option.none() }],
};

describe("ConnectionDriver", () => {
  it.effect.each([
    ["another environment", "environment-2", []],
    ["this environment", "environment-1", ["BearerConnectionTarget"]],
  ] as const)(
    "a route switch prepares credentials only when the route answers for %s",
    ([, answeredBy, expected]) => {
      const prepared: Array<string> = [];
      return Effect.gen(function* () {
        const driver = yield* ConnectionDriver.ConnectionDriver;
        const exit = yield* Effect.exit(
          Effect.scoped(
            driver.connectRoute(LAN_ENTRY, { target: LAN_TARGET, profile: LAN_ENTRY.profile }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(prepared).toEqual(expected);
      }).pipe(Effect.provide(realDriver(answeredBy, prepared)));
    },
  );

  it.effect("a silent route's network failure does not hide an answered route's refusal", () =>
    Effect.gen(function* () {
      const refused = new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
      });
      const attempted: Array<string> = [];
      const error = yield* ConnectionDriver.connectOverRoutes(
        ENTRY,
        (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            route.target === ENTRY.target ? "answered" : "silent",
          ),
        (route) => {
          attempted.push(route.target.label);
          return route.target === ENTRY.target
            ? Effect.fail(refused)
            : Effect.fail(
                new ConnectionTransientError({ reason: "transport", detail: "Timed out." }),
              );
        },
      ).pipe(Effect.scoped, Effect.flip);

      // A refusal does not retry, so the silent route still gets its chance to connect.
      expect(attempted).toHaveLength(2);
      expect(error).toBe(refused);
    }),
  );

  it.effect("connects over a late-answering route without waiting for still-silent routes", () =>
    Effect.gen(function* () {
      const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
      const dead = new BearerConnectionTarget({ ...environment, connectionId: "dead-tailnet" });
      const slow = new BearerConnectionTarget({ ...environment, connectionId: "slow-lan" });
      const connection = {
        prepared: { target: slow } as PreparedConnection,
        session: {} as RpcSession.RpcSession,
      };
      let deadCheckInterrupted = false;
      const attempted: Array<string> = [];

      const fiber = yield* ConnectionDriver.connectOverRoutes(
        {
          target: dead,
          profile: Option.none(),
          enabled: true,
          alternateRoutes: [{ target: slow, profile: Option.none() }],
        },
        (route) =>
          route.target === dead
            ? Effect.sleep("2500 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("silent"),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    deadCheckInterrupted = true;
                  }),
                ),
              )
            : Effect.sleep("600 millis").pipe(Effect.as<ConnectionDriver.RouteCheck>("answered")),
        (route) => {
          attempted.push(route.target === dead ? "dead-tailnet" : "slow-lan");
          return Effect.succeed(connection);
        },
      ).pipe(Effect.scoped, Effect.forkChild);

      yield* TestClock.adjust("600 millis");

      const exit = fiber.pollUnsafe();
      expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
        connection.prepared,
      );
      expect(attempted).toEqual(["slow-lan"]);
      expect(deadCheckInterrupted).toBe(true);
    }),
  );

  it.effect.each([
    { routeOrder: "responsive", expected: ["relay", "first-late", "second-late"] },
    { routeOrder: "saved", expected: ["first-late", "second-late"] },
  ] as const)(
    "uses $routeOrder order when preferred routes answer after the head start",
    ({ routeOrder, expected }) =>
      Effect.gen(function* () {
        const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
        const firstLate = new BearerConnectionTarget({
          ...environment,
          connectionId: "first-late",
        });
        const secondLate = new BearerConnectionTarget({
          ...environment,
          connectionId: "second-late",
        });
        const stillSilent = new BearerConnectionTarget({
          ...environment,
          connectionId: "still-silent",
        });
        const relay = new RelayConnectionTarget(environment);
        const connection = {
          prepared: { target: secondLate } as PreparedConnection,
          session: {} as RpcSession.RpcSession,
        };
        const attempted: Array<string> = [];

        const fiber = yield* ConnectionDriver.connectOverRoutes(
          {
            target: firstLate,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [
              { target: secondLate, profile: Option.none() },
              { target: stillSilent, profile: Option.none() },
              { target: relay, profile: Option.none() },
            ],
          },
          (route) => {
            if (route.target === relay)
              return Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");
            if (route.target === firstLate)
              return Effect.sleep("600 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("answered"),
              );
            if (route.target === secondLate)
              return Effect.sleep("550 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("answered"),
              );
            return Effect.sleep("2500 millis").pipe(
              Effect.as<ConnectionDriver.RouteCheck>("silent"),
            );
          },
          (route) => {
            if (route.target === relay) {
              attempted.push("relay");
              return Effect.sleep("300 millis").pipe(
                Effect.andThen(
                  Effect.fail(
                    new ConnectionTransientError({
                      reason: "transport",
                      detail: "Relay unavailable.",
                    }),
                  ),
                ),
              );
            }
            if (route.target === firstLate) {
              attempted.push("first-late");
              return Effect.fail(
                new ConnectionTransientError({
                  reason: "transport",
                  detail: "First route failed.",
                }),
              );
            }
            attempted.push("second-late");
            return Effect.succeed(connection);
          },
          routeOrder,
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* TestClock.adjust("800 millis");

        const exit = fiber.pollUnsafe();
        expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
          connection.prepared,
        );
        expect(attempted).toEqual(expected);
      }),
  );

  describe("publish-only relay", () => {
    const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
    const relay = {
      target: new RelayConnectionTarget(environment),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "tunnel",
        failureCause: "tunnel_not_enabled",
        detail: "The host only publishes activity.",
      }),
    };
    const unreachable = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "unreachable" }),
      profile: Option.none(),
      failure: new ConnectionTransientError({
        reason: "transport",
        detail: "The host is restarting.",
      }),
    };

    it.effect.each([
      {
        name: "keeps the refusal when relay is the only route",
        primary: relay,
        alternates: [],
        expected: relay.failure,
      },
      {
        name: "allows retries when a direct route cannot reach the host",
        primary: unreachable,
        alternates: [relay],
        expected: unreachable.failure,
      },
    ])("$name", ({ primary, alternates, expected }) =>
      Effect.gen(function* () {
        const routes = [primary, ...alternates];
        const error = yield* ConnectionDriver.connectOverRoutes(
          {
            target: primary.target,
            profile: primary.profile,
            enabled: true,
            alternateRoutes: alternates,
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) => Effect.fail(routes.find(({ target }) => target === route.target)!.failure),
        ).pipe(Effect.scoped, Effect.flip);

        expect(error).toBe(expected);
      }),
    );

    it.effect("still tries a later silent direct route after the first one fails", () =>
      Effect.gen(function* () {
        const usable = new BearerConnectionTarget({ ...environment, connectionId: "usable" });
        const connection = {
          prepared: { target: usable } as PreparedConnection,
          session: {} as RpcSession.RpcSession,
        };
        const lease = yield* ConnectionDriver.connectOverRoutes(
          {
            target: unreachable.target,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [{ target: usable, profile: Option.none() }, relay],
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) =>
            route.target === usable
              ? Effect.succeed(connection)
              : Effect.fail(route.target === relay.target ? relay.failure : unreachable.failure),
        ).pipe(Effect.scoped);

        expect(lease.prepared).toBe(connection.prepared);
      }),
    );

    it.effect("skips LAN routes immediately when networkTransport is cellular", () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("environment-1");
        const lanTarget = new BearerConnectionTarget({
          environmentId,
          label: "LAN",
          connectionId: "conn-lan",
        });
        const lanProfile = new BearerConnectionProfile({
          connectionId: "conn-lan",
          environmentId,
          label: "LAN",
          httpBaseUrl: "http://192.168.1.42:3773/",
          wsBaseUrl: "ws://192.168.1.42:3773/",
        });
        const relayTarget = new RelayConnectionTarget({
          environmentId,
          label: "Relay",
        });
        const checked: Array<string> = [];
        const attempted: Array<string> = [];
        const relayConnection: ConnectionDriver.RouteConnection = {
          prepared: {
            environmentId,
            label: "Relay",
            httpBaseUrl: "https://relay.example.com/",
            socketUrl: "wss://relay.example.com/ws",
            httpAuthorization: null,
            target: relayTarget,
          },
          session: {} as never,
        };

        const lease = yield* ConnectionDriver.connectOverRoutes(
          {
            target: lanTarget,
            profile: Option.some(lanProfile),
            enabled: true,
            alternateRoutes: [{ target: relayTarget, profile: Option.none() }],
          },
          (route) => {
            checked.push(route.target._tag);
            return Effect.never;
          },
          (route) => {
            attempted.push(route.target._tag);
            return Effect.succeed(relayConnection);
          },
          "responsive",
          "cellular",
        ).pipe(Effect.scoped);

        expect(checked).toEqual([]);
        expect(attempted).toEqual(["RelayConnectionTarget"]);
        expect(lease.prepared).toBe(relayConnection.prepared);
      }),
    );
  });

  describe("a paired address that moved", () => {
    const target = new BearerConnectionTarget({
      environmentId: EnvironmentId.make("environment-1"),
      label: "Mac mini",
      connectionId: "relay-port",
    });
    const entry: ConnectionCatalogEntry = {
      target,
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId: target.connectionId,
          environmentId: target.environmentId,
          label: target.label,
          httpBaseUrl: "https://mini.relay.example:28443/",
          wsBaseUrl: "wss://mini.relay.example:28443/",
        }),
      ),
      enabled: true,
    };
    // The saved port is closed; the same name answers on the default port.
    const movedDriver = (answeredBy: string, refusal?: ConnectionBlockedError) =>
      ConnectionDriver.layer.pipe(
        Layer.provide([
          layerRemoteHttpClient((input) =>
            String(input) === "https://mini.relay.example/.well-known/t3/environment"
              ? Promise.resolve(
                  Response.json({
                    environmentId: answeredBy,
                    label: "Mac mini",
                    platform: { os: "darwin", arch: "arm64" },
                    serverVersion: "0.0.0-test",
                    capabilities: { repositoryIdentity: true },
                  }),
                )
              : Promise.reject(new TypeError("fetch failed")),
          ),
          Layer.mock(ConnectionResolver.ConnectionResolver)({
            prepare: () =>
              Effect.fail(
                refusal ??
                  new ConnectionTransientError({
                    reason: "transport",
                    detail: "TLS connect error",
                  }),
              ),
          }),
          Layer.mock(RpcSession.RpcSessionFactory)({}),
          Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
            rememberCheckedDescriptor: () => Effect.void,
          }),
        ]),
      );
    const keyMismatch = new ConnectionBlockedError({
      reason: "authentication",
      hop: "device",
      failureCause: "host_key_mismatch",
      detail: "The environment presented a different host key.",
    });

    it.effect("stops retrying and names where the same host answers now", () =>
      Effect.gen(function* () {
        const driver = yield* ConnectionDriver.ConnectionDriver;
        const error = yield* Effect.flip(Effect.scoped(driver.connect(entry, () => Effect.void)));
        expect(error).toBeInstanceOf(ConnectionBlockedError);
        expect(error).toMatchObject({
          failureCause: "route_moved",
          relocatedHttpBaseUrl: "https://mini.relay.example/",
        });
      }).pipe(Effect.provide(movedDriver("environment-1"))),
    );

    it.effect("names the move when the saved port answers with another host key", () =>
      Effect.gen(function* () {
        const driver = yield* ConnectionDriver.ConnectionDriver;
        const error = yield* Effect.flip(Effect.scoped(driver.connect(entry, () => Effect.void)));
        expect(error).toMatchObject({
          failureCause: "route_moved",
          relocatedHttpBaseUrl: "https://mini.relay.example/",
        });
      }).pipe(Effect.provide(movedDriver("environment-1", keyMismatch))),
    );

    it.effect("keeps the key refusal when another host answers on the default port", () =>
      Effect.gen(function* () {
        const driver = yield* ConnectionDriver.ConnectionDriver;
        const error = yield* Effect.flip(Effect.scoped(driver.connect(entry, () => Effect.void)));
        expect(error).toMatchObject({ failureCause: "host_key_mismatch" });
      }).pipe(Effect.provide(movedDriver("environment-2", keyMismatch))),
    );

    it.effect("keeps retrying when another host answers on the default port", () =>
      Effect.gen(function* () {
        const driver = yield* ConnectionDriver.ConnectionDriver;
        const error = yield* Effect.flip(Effect.scoped(driver.connect(entry, () => Effect.void)));
        expect(error).toBeInstanceOf(ConnectionTransientError);
        expect(error).not.toHaveProperty("failureCause");
      }).pipe(Effect.provide(movedDriver("environment-2"))),
    );
  });

  describe("direct-header bearer handshake diagnosis", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const target = new BearerConnectionTarget({
      environmentId,
      label: "Mac mini",
      connectionId: "bearer-1",
    });
    const entry: ConnectionCatalogEntry = {
      target,
      profile: Option.none(),
      enabled: true,
      alternateRoutes: [],
    };
    const transportFailure = new ConnectionTransientError({
      reason: "transport",
      detail: "Mac mini could not establish a WebSocket connection.",
      hop: "server",
      via: "direct",
    });

    const makeDriverLayer = (input: {
      readonly socketHeaders?: Readonly<Record<string, string>>;
      readonly fetchResponse: () => Promise<Response>;
    }) => {
      const fetchCalls: Array<string> = [];
      const prepared: PreparedConnection = {
        environmentId,
        label: "Mac mini",
        httpBaseUrl: "https://host.example.test",
        socketUrl: "wss://host.example.test/ws",
        ...(input.socketHeaders ? { socketHeaders: input.socketHeaders } : {}),
        httpAuthorization: { _tag: "Bearer", token: "legacy-bearer-token" },
        target,
      };
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: () => Effect.succeed(prepared),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () =>
                Effect.succeed({
                  ready: Effect.fail(transportFailure),
                } as unknown as RpcSession.RpcSession),
            }),
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              rememberCheckedDescriptor: () => Effect.void,
              authorizeDpop: () => Effect.die("unused"),
              authorizeDirectDpop: () => Effect.die("unused"),
              authorizeDirectDpopHttp: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.void,
            }),
            FetchHttpClient.layer.pipe(
              Layer.provide(
                Layer.succeed(FetchHttpClient.Fetch, (url) => {
                  fetchCalls.push(String(url));
                  return input.fetchResponse();
                }),
              ),
            ),
          ),
        ),
      );
      return { layer, fetchCalls };
    };

    it.effect.each([
      { credentialFailureReason: "session_expired", expectedCause: "session_expired" },
      { credentialFailureReason: "session_revoked", expectedCause: "session_revoked" },
    ] as const)(
      "probes /api/auth/websocket-ticket/rpc on direct-header bearer handshake failure ($credentialFailureReason)",
      ({ credentialFailureReason, expectedCause }) =>
        Effect.gen(function* () {
          const { layer, fetchCalls } = makeDriverLayer({
            socketHeaders: { authorization: "Bearer legacy-bearer-token" },
            fetchResponse: () =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_credential",
                    credentialFailureReason,
                    traceId: `trace-${credentialFailureReason}`,
                  },
                  { status: 401 },
                ),
              ),
          });

          const error = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

          expect(error).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "authentication",
            failureCause: expectedCause,
            hop: "server",
            via: "direct",
            traceId: `trace-${credentialFailureReason}`,
          });
          expect(fetchCalls).toEqual(["https://host.example.test/api/auth/websocket-ticket/rpc"]);
        }),
    );

    it.effect(
      "keeps the transport error when the bearer credential is still valid on the probe",
      () =>
        Effect.gen(function* () {
          const { layer, fetchCalls } = makeDriverLayer({
            socketHeaders: { authorization: "Bearer legacy-bearer-token" },
            fetchResponse: () =>
              Promise.resolve(
                Response.json({
                  ticket: "still-valid-ticket",
                  expiresAt: "2026-06-06T01:00:00.000Z",
                }),
              ),
          });

          const error = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

          expect(error).toBe(transportFailure);
          expect(fetchCalls).toEqual(["https://host.example.test/api/auth/websocket-ticket/rpc"]);
        }),
    );

    it.effect("does not probe on transport failure when socketHeaders are absent", () =>
      Effect.gen(function* () {
        const { layer, fetchCalls } = makeDriverLayer({
          fetchResponse: () => Promise.reject(new Error("unexpected probe")),
        });

        const error = yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          return yield* driver.connect(entry, () => Effect.void);
        }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

        expect(error).toBe(transportFailure);
        expect(fetchCalls).toEqual([]);
      }),
    );
  });
});
