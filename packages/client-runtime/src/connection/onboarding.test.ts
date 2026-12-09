import {
  AuthStandardClientScopes,
  EnvironmentId,
  type HostKeyPin,
  type AuthEnvironmentScope,
  type DpopFailureReason,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import {
  deriveHttpRequestKeys,
  generatePairingSecret,
  respondServerHandshake,
  type E2eeHandshakeRequest,
} from "@t3tools/shared/e2ee/handshake";
import {
  decryptHttpMessage,
  encryptHttpMessage,
  parseE2eeHttpHeader,
  verifyE2eeHttpHeader,
  type E2eeHttpRequestHeader,
} from "@t3tools/shared/e2ee/httpTunnel";
import {
  E2EE_HANDSHAKE_PATH,
  E2EE_HTTP_CONTENT_TYPE,
  E2EE_HTTP_HEADER,
  E2EE_HTTP_TUNNEL_PATH,
  E2eeDirection,
  toBase64Url,
} from "@t3tools/shared/e2ee/protocol";
import { setE2eePairingSecretOnUrl } from "@t3tools/shared/remote";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RpcHttp from "../rpc/http.ts";
import type * as RpcSession from "../rpc/session.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as Persistence from "../platform/persistence.ts";
import { fetchRemoteSessionState } from "../authorization/remote.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionRegistration,
  PrimaryConnectionRegistration,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  ConnectionBlockedError,
  type ConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
} from "./model.ts";
import * as Onboarding from "./onboarding.ts";
import { prepareBearerConnectionUpdate, preparePairingRegistration } from "./onboarding.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import { connectionRoutes, routeHttpBaseUrl } from "./routes.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import { layerMemoryE2eeKeyStore } from "../e2ee/e2eeKeyStore.ts";

const layerClientPresentation = Layer.succeed(
  ClientCapabilities.ClientPresentation,
  ClientCapabilities.ClientPresentation.of({
    metadata: {
      label: "T3 Code Test",
      deviceType: "desktop",
      os: "Test OS",
    },
  }),
);

const PAIRED_ENVIRONMENT = "environment-paired";

function makePairingFetch(
  calls: Array<{ readonly url: string; readonly init: RequestInit }>,
  options?: {
    readonly failDescriptor?: boolean;
    readonly failExchange?: boolean;
    readonly failExchangeDpopReason?: DpopFailureReason;
    readonly protocolVersion?: number;
    readonly selfUpdate?: boolean;
    readonly grantScopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly exchangeGate?: { readonly reached: () => void; readonly release: Promise<void> };
    readonly accessTokenRenewal?: boolean;
    /** An E2EE peer: answers the handshake and decrypts the tunnel, logging inner paths here. */
    readonly e2ee?: { readonly pairingSecret: Uint8Array; readonly innerPaths: Array<string> };
  },
): typeof globalThis.fetch {
  const grantScopes = options?.grantScopes ?? AuthStandardClientScopes;
  const serverKeys = new Map<string, Uint8Array>();
  let sessionScopes: ReadonlyArray<string> = [];

  const tokenExchangeResponse = (body: string, headers: Headers): Promise<Response> => {
    if (options?.failExchange === true) {
      return Promise.resolve(
        Response.json(
          {
            _tag: "EnvironmentAuthInvalidError",
            code: "auth_invalid",
            reason: "invalid_credential",
            ...(options.failExchangeDpopReason !== undefined
              ? { dpopFailureReason: options.failExchangeDpopReason }
              : {}),
            traceId: "trace-pairing-test",
          },
          { status: 401 },
        ),
      );
    }
    const requestedScope = new URLSearchParams(body).get("scope");
    sessionScopes = requestedScope === null ? grantScopes : requestedScope.split(" ");
    if (!sessionScopes.every((scope) => grantScopes.some((granted) => granted === scope))) {
      return Promise.resolve(
        Response.json(
          {
            _tag: "EnvironmentRequestInvalidError",
            code: "invalid_request",
            reason: "scope_not_granted",
            traceId: "pairing-scope-test",
          },
          { status: 400 },
        ),
      );
    }
    const dpop = headers.has("dpop");
    const granted = Response.json({
      access_token: dpop ? "dpop-token" : "bearer-token",
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      token_type: dpop ? "DPoP" : "Bearer",
      expires_in: 3600,
      scope: sessionScopes.join(" "),
    });
    const gate = options?.exchangeGate;
    if (gate === undefined) return Promise.resolve(granted);
    gate.reached();
    return gate.release.then(() => granted);
  };

  return (async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const { pathname } = new URL(url);

    if (url.endsWith("/.well-known/t3/environment")) {
      if (options?.failDescriptor === true) {
        return Response.json({ message: "descriptor unavailable" }, { status: 503 });
      }
      return Response.json({
        environmentId: PAIRED_ENVIRONMENT,
        label: "Paired environment",
        platform: {
          os: "linux",
          arch: "x64",
        },
        serverVersion: "0.0.0-test",
        orchestrationProtocolVersion: options?.protocolVersion ?? ORCHESTRATION_PROTOCOL_VERSION,
        capabilities: {
          repositoryIdentity: true,
          ...(options?.selfUpdate === true ? { serverSelfUpdate: "boot-service" } : {}),
          ...(options?.accessTokenRenewal === true ? { accessTokenRenewal: true } : {}),
        },
      });
    }

    if (pathname === E2EE_HANDSHAKE_PATH) {
      const request = JSON.parse(String(init.body ?? "{}")) as E2eeHandshakeRequest;
      const { response, derived } = respondServerHandshake({
        request,
        pairingSecret: options?.e2ee?.pairingSecret ?? new Uint8Array(32),
        environmentId: PAIRED_ENVIRONMENT,
      });
      serverKeys.set(derived.deviceKeyIdB64u, derived.deviceKey);
      return Response.json(response);
    }

    if (pathname === E2EE_HTTP_TUNNEL_PATH) {
      const parsed = parseE2eeHttpHeader(new Headers(init.headers).get(E2EE_HTTP_HEADER) ?? "");
      const deviceKey = serverKeys.get(parsed.deviceKeyIdB64u);
      if (deviceKey === undefined) {
        return Response.json({ code: "unknown_device" }, { status: 401 });
      }
      verifyE2eeHttpHeader({ parsed, deviceKey });
      const { requestKey, responseKey } = deriveHttpRequestKeys({
        deviceKey,
        deviceKeyId: parsed.deviceKeyId,
        environmentId: PAIRED_ENVIRONMENT,
        reqNonce: parsed.reqNonce,
      });
      const bodyBytes =
        init.body instanceof Uint8Array
          ? init.body
          : new Uint8Array(await new Response(init.body).arrayBuffer());
      const decoded = await decryptHttpMessage<E2eeHttpRequestHeader>({
        key: requestKey,
        reqNonce: parsed.reqNonce,
        direction: E2eeDirection.ClientToServer,
        ciphertext: bodyBytes,
      });
      options?.e2ee?.innerPaths.push(decoded.header.path);
      const innerHeaders = new Headers();
      for (const [name, value] of Object.entries(decoded.header.headers)) {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (typeof item === "string") innerHeaders.append(name, item);
        }
      }
      const innerResponse = await tokenExchangeResponse(
        new TextDecoder().decode(decoded.body),
        innerHeaders,
      );
      const resCipher = await encryptHttpMessage({
        key: responseKey,
        reqNonce: parsed.reqNonce,
        direction: E2eeDirection.ServerToClient,
        header: {
          status: innerResponse.status,
          headers: {
            "content-type": innerResponse.headers.get("content-type") ?? "application/json",
          },
        },
        body: new Uint8Array(await innerResponse.arrayBuffer()),
      });
      return new Response(resCipher.slice().buffer as ArrayBuffer, {
        status: 200,
        headers: { "content-type": E2EE_HTTP_CONTENT_TYPE },
      });
    }

    if (url.endsWith("/oauth/token")) {
      const body =
        init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init.body);
      return tokenExchangeResponse(body, new Headers(init.headers));
    }

    if (url.endsWith("/api/auth/session")) {
      return Response.json({
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["bearer-access-token"],
          sessionCookieName: "t3_session",
        },
        scopes: sessionScopes,
        sessionMethod: "bearer-access-token",
      });
    }

    return Promise.reject(new Error(`Unexpected request: ${url}`));
  }) satisfies typeof fetch;
}

function layerPairingHttp(
  calls: Array<{ readonly url: string; readonly init: RequestInit }>,
  options?: Parameters<typeof makePairingFetch>[1],
) {
  return RpcHttp.layerRemoteHttpClient(makePairingFetch(calls, options));
}

function layerPairingOnboarding(
  options?: Parameters<typeof layerPairingHttp>[1],
  calls: Array<{ readonly url: string; readonly init: RequestInit }> = [],
  provision?: ClientCapabilities.SshEnvironmentGateway["Service"]["provision"],
  savedCredential?: BearerConnectionCredential,
) {
  const dependencies = Layer.mergeAll(
    layerClientPresentation,
    layerPairingHttp(calls, options),
    layerMemoryE2eeKeyStore(),
    Layer.mock(Persistence.ConnectionTargetStore)({
      list: Effect.succeed([]),
      listDisabled: Effect.succeed([]),
      listPinned: Effect.succeed([]),
    }),
    Layer.mock(Persistence.ConnectionRegistrationStore)({
      register: () => Effect.void,
      setEnabled: () => Effect.void,
      setPinned: () => Effect.void,
    }),
    Layer.mock(Persistence.EnvironmentCacheStore)({}),
    Layer.mock(ConnectionProfileStore.ConnectionProfileStore)({}),
    Layer.mock(ConnectionCredentialStore.ConnectionCredentialStore)({
      get: () => Effect.succeed(Option.fromUndefinedOr(savedCredential)),
      put: () => Effect.void,
    }),
    Layer.mock(ClientCapabilities.SshEnvironmentGateway)(provision ? { provision } : {}),
    Layer.succeed(
      Connectivity.Connectivity,
      Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
    ),
    Layer.mock(ConnectionDriver.ConnectionDriver)({ connect: () => Effect.never }),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
    ),
  );
  return Onboarding.layer.pipe(
    Layer.provideMerge(EnvironmentRegistry.layer.pipe(Layer.provideMerge(dependencies))),
  );
}

const PAIRED_ENVIRONMENT_ID = EnvironmentId.make("environment-paired");
const PAIRING_INPUT = { host: "remote.example.test", pairingCode: "pairing-token" };
const PAIRED_PROFILE = new BearerConnectionProfile({
  connectionId: "bearer:environment-paired:https://remote.example.test",
  environmentId: PAIRED_ENVIRONMENT_ID,
  label: "Paired environment",
  httpBaseUrl: "https://remote.example.test/",
  wsBaseUrl: "wss://remote.example.test/",
});
const UNSUPPORTED_ERROR = new ConnectionBlockedError({
  reason: "unsupported",
  detail: "The saved server used an incompatible orchestration protocol.",
});

const registerSwitchedOffEnvironment = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const registration = new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: PAIRED_ENVIRONMENT_ID,
      connectionId: PAIRED_PROFILE.connectionId,
      label: "Old label",
    }),
    profile: new BearerConnectionProfile({ ...PAIRED_PROFILE, label: "Old label" }),
    credential: new BearerConnectionCredential({ token: "old-token" }),
  });
  yield* registry.register(registration);
  yield* registry.setEnabled(PAIRED_ENVIRONMENT_ID, false);
  yield* registry.setCompatibility(PAIRED_ENVIRONMENT_ID, UNSUPPORTED_ERROR);
  const entries = yield* SubscriptionRef.get(registry.entries);
  expect(entries.get(PAIRED_ENVIRONMENT_ID)).toEqual({
    target: registration.target,
    profile: Option.some(registration.profile),
    enabled: false,
    unsupportedReason: UNSUPPORTED_ERROR.message,
  });
  return entries;
});

describe("connection onboarding", () => {
  it.effect("prepares a persisted bearer registration from pairing details", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const registration = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      }).pipe(Effect.provide(layerPairingOnboarding(undefined, calls)));

      expect(registration).toMatchObject({
        _tag: "BearerConnectionRegistration",
        target: {
          environmentId: "environment-paired",
          label: "Paired environment",
          connectionId: "bearer:environment-paired:https://remote.example.test",
        },
        profile: {
          environmentId: "environment-paired",
          label: "Paired environment",
          connectionId: "bearer:environment-paired:https://remote.example.test",
          httpBaseUrl: "https://remote.example.test/",
          wsBaseUrl: "wss://remote.example.test/",
        },
        credential: {
          token: "bearer-token",
        },
      });
      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
        "https://remote.example.test/oauth/token",
      ]);

      const tokenRequest = calls.find((call) => call.url.endsWith("/oauth/token"));
      const tokenBody =
        tokenRequest?.init.body instanceof Uint8Array
          ? new TextDecoder().decode(tokenRequest.init.body)
          : String(tokenRequest?.init.body);
      const tokenParams = new URLSearchParams(tokenBody);
      expect(tokenParams.get("subject_token")).toBe("pairing-token");
      expect(tokenParams.has("scope")).toBe(false);
      expect(tokenParams.get("client_label")).toBe("T3 Code Test");
      expect(tokenParams.get("client_device_type")).toBe("desktop");
      expect(tokenParams.get("client_os")).toBe("Test OS");
    }),
  );

  it.effect("sends the pairing token exchange through the E2EE tunnel once the handshake ran", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const innerPaths: Array<string> = [];
      const pairingSecret = generatePairingSecret();
      const options = { e2ee: { pairingSecret, innerPaths } };
      // Onboarding talks to the peer over globalThis.fetch, so the tunnel
      // layer wraps the same mocked peer.
      const originalFetch = globalThis.fetch;
      globalThis.fetch = makePairingFetch(calls, options);
      try {
        const pairingUrl = setE2eePairingSecretOnUrl(
          new URL("https://remote.example.test/#token=pairing-token"),
          toBase64Url(pairingSecret),
        ).toString();
        const registration = yield* preparePairingRegistration({ pairingUrl }).pipe(
          Effect.provide(layerPairingOnboarding(options, calls)),
        );
        expect(registration).toMatchObject({ credential: { token: "bearer-token" } });
      } finally {
        globalThis.fetch = originalFetch;
      }
      // Nothing hit /oauth/token in the clear: the exchange rode the tunnel.
      expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
        "/.well-known/t3/environment",
        E2EE_HANDSHAKE_PATH,
        E2EE_HTTP_TUNNEL_PATH,
      ]);
      expect(innerPaths).toEqual(["/oauth/token"]);
    }),
  );

  it.effect(
    "turns a switched-off environment back on, with the server's name, when paired again",
    () =>
      Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const onboarding = yield* Onboarding.ConnectionOnboarding;
        yield* registerSwitchedOffEnvironment;

        const environmentId = yield* onboarding.registerPairing(PAIRING_INPUT);

        expect(environmentId).toBe(PAIRED_ENVIRONMENT_ID);
        const entries = yield* SubscriptionRef.get(registry.entries);
        const entry = entries.get(environmentId);
        expect(entries.size).toBe(1);
        expect(entry?.enabled).toBe(true);
        expect(entry?.unsupportedReason).toBeUndefined();
        expect(entry?.profile).toEqual(Option.some(PAIRED_PROFILE));
        expect(entry?.target).toEqual(
          new BearerConnectionTarget({
            environmentId,
            connectionId: PAIRED_PROFILE.connectionId,
            label: "Paired environment",
          }),
        );
      }).pipe(Effect.provide(layerPairingOnboarding())),
  );

  it.effect("refuses a pairing link that claims a saved environment from a new address", () => {
    const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
    return Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const before = yield* registerSwitchedOffEnvironment;

      const error = yield* onboarding
        .registerPairing({ host: "attacker.example.test", pairingCode: "pairing-token" })
        .pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
      expect(yield* SubscriptionRef.get(registry.entries)).toEqual(before);
      expect(calls.map((call) => call.url)).toEqual([
        "https://attacker.example.test/.well-known/t3/environment",
      ]);
    }).pipe(Effect.provide(layerPairingOnboarding(undefined, calls)));
  });

  it.effect(
    "refuses to add an SSH route to a saved environment during untargeted onboarding",
    () => {
      const target = {
        alias: "devbox",
        hostname: "devbox.example.test",
        username: "developer",
        port: 22,
      };
      return Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const onboarding = yield* Onboarding.ConnectionOnboarding;
        const before = yield* registerSwitchedOffEnvironment;

        const result = yield* onboarding.registerSsh({ target }).pipe(Effect.result);

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ConnectionBlockedError", reason: "configuration" },
        });
        expect(yield* SubscriptionRef.get(registry.entries)).toEqual(before);
      }).pipe(
        Effect.provide(
          layerPairingOnboarding(undefined, [], () =>
            Effect.succeed({
              environmentId: PAIRED_ENVIRONMENT_ID,
              label: "Remote development box",
              bootstrap: {
                target,
                httpBaseUrl: "http://127.0.0.1:3201",
                wsBaseUrl: "ws://127.0.0.1:3201",
                pairingToken: "pairing-token",
              },
              bearerToken: "bearer-token",
            }),
          ),
        ),
      );
    },
  );

  it.effect("turns a switched-off environment back on when connected over SSH", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.test",
      username: "developer",
      port: 22,
    };
    const settlements: boolean[] = [];
    return Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      yield* registerSwitchedOffEnvironment;

      const environmentId = yield* onboarding.registerSsh({
        target,
        expectedEnvironmentId: PAIRED_ENVIRONMENT_ID,
      });

      expect(environmentId).toBe(PAIRED_ENVIRONMENT_ID);
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
      expect(entry?.enabled).toBe(true);
      expect(entry?.unsupportedReason).toBeUndefined();
      expect(entry?.target.label).toBe("Remote development box");
      expect(settlements).toEqual([true]);
    }).pipe(
      Effect.provide(
        layerPairingOnboarding(undefined, [], () =>
          Effect.succeed({
            environmentId: PAIRED_ENVIRONMENT_ID,
            label: "Remote development box",
            bootstrap: {
              target,
              httpBaseUrl: "http://127.0.0.1:3201",
              wsBaseUrl: "ws://127.0.0.1:3201",
              pairingToken: "pairing-token",
            },
            bearerToken: "bearer-token",
            finishTunnelClaim: (retain) =>
              Effect.sync(() => {
                settlements.push(retain);
              }),
          }),
        ),
      ),
    );
  });

  it.effect("adds a new address as a route when pairing targets that environment", () =>
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      yield* registerSwitchedOffEnvironment;

      yield* onboarding.registerPairing({
        host: "lan.example.test",
        pairingCode: "pairing-token",
        expectedEnvironmentId: PAIRED_ENVIRONMENT_ID,
      });

      const entry = (yield* SubscriptionRef.get(registry.entries)).get(PAIRED_ENVIRONMENT_ID);
      expect(entry === undefined ? [] : connectionRoutes(entry).map(routeHttpBaseUrl)).toEqual(
        expect.arrayContaining(["https://remote.example.test/", "https://lan.example.test/"]),
      );
    }).pipe(Effect.provide(layerPairingOnboarding())),
  );

  it.effect(
    "re-pairs an outdated self-updatable environment so its connection can be rechecked",
    () =>
      Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const onboarding = yield* Onboarding.ConnectionOnboarding;
        yield* registerSwitchedOffEnvironment;
        yield* registry.setCompatibility(
          PAIRED_ENVIRONMENT_ID,
          new ConnectionBlockedError({
            reason: "unsupported",
            detail: "The saved server needs an update.",
            serverUpdateRequired: true,
          }),
        );
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(PAIRED_ENVIRONMENT_ID),
        ).toMatchObject({
          enabled: false,
          serverUpdateRequired: true,
        });

        const environmentId = yield* onboarding.registerPairing(PAIRING_INPUT);

        expect(environmentId).toBe(PAIRED_ENVIRONMENT_ID);
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
        expect(entry?.enabled).toBe(true);
        expect(entry?.unsupportedReason).toBeUndefined();
        expect(entry?.serverUpdateRequired).toBeUndefined();
        expect(entry?.profile).toEqual(Option.some(PAIRED_PROFILE));
      }).pipe(
        Effect.provide(
          layerPairingOnboarding({
            protocolVersion: ORCHESTRATION_PROTOCOL_VERSION - 1,
            selfUpdate: true,
          }),
        ),
      ),
  );

  it.effect.each([
    {
      kind: "primary",
      registration: new PrimaryConnectionRegistration({
        target: new PrimaryConnectionTarget({
          environmentId: PAIRED_ENVIRONMENT_ID,
          label: "Host environment",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        }),
      }),
    },
  ] as const)(
    "leaves a platform-managed $kind environment untouched when its id is paired",
    ({ registration }) =>
      Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const onboarding = yield* Onboarding.ConnectionOnboarding;
        yield* registry.reconcilePlatform([registration]);
        yield* registry.setCompatibility(PAIRED_ENVIRONMENT_ID, UNSUPPORTED_ERROR);
        const before = yield* SubscriptionRef.get(registry.entries);
        expect(before.get(PAIRED_ENVIRONMENT_ID)).toMatchObject({
          enabled: true,
          unsupportedReason: UNSUPPORTED_ERROR.message,
        });

        const environmentId = yield* onboarding.registerPairing(PAIRING_INPUT);

        expect(environmentId).toBe(PAIRED_ENVIRONMENT_ID);
        expect(yield* SubscriptionRef.get(registry.entries)).toEqual(before);
      }).pipe(Effect.provide(layerPairingOnboarding())),
  );

  it.effect("leaves a switched-off environment unchanged when the pairing exchange fails", () =>
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const before = yield* registerSwitchedOffEnvironment;

      const error = yield* onboarding.registerPairing(PAIRING_INPUT).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "authentication",
        traceId: "trace-pairing-test",
      });
      const after = yield* SubscriptionRef.get(registry.entries);
      expect(after).toEqual(before);
      expect(after.get(PAIRED_ENVIRONMENT_ID)?.enabled).toBe(false);
      expect(after.get(PAIRED_ENVIRONMENT_ID)?.unsupportedReason).toBe(UNSUPPORTED_ERROR.message);
    }).pipe(Effect.provide(layerPairingOnboarding({ failExchange: true }))),
  );

  it.effect("rejects an incompatible server without consuming the pairing credential", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const error = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      }).pipe(
        Effect.provide(
          layerPairingOnboarding({ protocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1 }, calls),
        ),
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "unsupported" });
      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
      ]);
    }),
  );
  it.effect.each([{ label: "read-only", scopes: ["orchestration:read"] }] as const)(
    "preserves the $label grant when pairing a remote environment",
    ({ scopes }) =>
      Effect.gen(function* () {
        const registration = yield* preparePairingRegistration({
          host: "remote.example.test",
          pairingCode: "pairing-token",
        });

        assert(registration.credential._tag === "BearerConnectionCredential");
        const session = yield* fetchRemoteSessionState({
          httpBaseUrl: registration.profile.httpBaseUrl,
          bearerToken: registration.credential.token,
        });

        expect(session.authenticated).toBe(true);
        expect(session.scopes).toEqual(scopes);
      }).pipe(Effect.provide(layerPairingOnboarding({ grantScopes: scopes }))),
  );

  it.effect.each([
    { name: "a host that renews, with a device key", renews: true, signer: true, dpop: true },
    { name: "a host that renews, without a device key", renews: true, signer: false, dpop: false },
    { name: "an older host, with a device key", renews: false, signer: true, dpop: false },
  ])("pairs with $name as DPoP: $dpop", ({ renews, signer, dpop }) =>
    Effect.gen(function* () {
      const registration = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      });
      expect(registration.credential).toMatchObject(
        dpop
          ? { _tag: "DpopConnectionCredential", accessToken: "dpop-token" }
          : { _tag: "BearerConnectionCredential", token: "bearer-token" },
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerPairingOnboarding({ accessTokenRenewal: renews }),
          signer
            ? Layer.succeed(
                ManagedRelay.ManagedRelayDpopSigner,
                ManagedRelay.ManagedRelayDpopSigner.of({
                  thumbprint: Effect.succeed("device-key"),
                  createProof: (proof) => Effect.succeed(`proof:${proof.url}`),
                }),
              )
            : Layer.empty,
        ),
      ),
    ),
  );

  it.effect("refuses to add a route that reaches a different machine, keeping the code", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const error = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
        expectedEnvironmentId: EnvironmentId.make("some-other-machine"),
      }).pipe(Effect.provide(layerPairingOnboarding(undefined, calls)), Effect.flip);
      expect(error).toMatchObject({ reason: "configuration" });
      expect(error.message).toContain("different machine");
      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
      ]);
    }),
  );

  it.effect("updates a bearer address while preserving the name, credential and identity", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-paired");
      const registration = yield* prepareBearerConnectionUpdate({
        input: {
          environmentId,
          httpBaseUrl: "http://100.65.180.100:3773/path",
        },
        entry: Option.some({
          target: new BearerConnectionTarget({
            environmentId,
            label: "Old label",
            connectionId: "bearer:environment-paired",
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "bearer:environment-paired",
              environmentId,
              label: "Old label",
              httpBaseUrl: "http://old.example.test/",
              wsBaseUrl: "ws://old.example.test/",
            }),
          ),
          enabled: true,
        }),
        credential: Option.some(new BearerConnectionCredential({ token: "bearer-token" })),
      });

      expect(registration).toMatchObject({
        target: {
          environmentId,
          label: "Old label",
          connectionId: "bearer:environment-paired",
        },
        profile: {
          environmentId,
          label: "Old label",
          httpBaseUrl: "http://100.65.180.100:3773/",
          wsBaseUrl: "ws://100.65.180.100:3773/",
        },
        credential: { token: "bearer-token" },
      });
    }),
  );

  describe("host key pin", () => {
    const PIN = `sha256/${"A".repeat(43)}` as HostKeyPin;
    const PINNED_LINK = `https://mini.relay.example.test/pair#token=pairing-token&hostKey=${PIN}`;

    const layerPinTrust = (
      trusted: Array<{ origin: string; pin: string; requestsBefore: number }>,
      calls: ReadonlyArray<unknown>,
    ) =>
      Layer.succeed(
        ClientCapabilities.HostKeyPinTrust,
        ClientCapabilities.HostKeyPinTrust.of({
          pinsEachPort: true,
          trust: ({ origin, hostKeyPin }) =>
            Effect.sync(() => {
              trusted.push({ origin, pin: hostKeyPin, requestsBefore: calls.length });
            }),
        }),
      );

    const pinnedEntry = (httpBaseUrl: string) => {
      const environmentId = EnvironmentId.make("environment-paired");
      return Option.some({
        target: new BearerConnectionTarget({
          environmentId,
          label: "Mini",
          connectionId: "bearer:environment-paired",
        }),
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: "bearer:environment-paired",
            environmentId,
            label: "Mini",
            httpBaseUrl,
            wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
            hostKeyPin: PIN,
          }),
        ),
        enabled: true,
      });
    };

    it.effect("hands the pin to the transport before the first request and saves it", () =>
      Effect.gen(function* () {
        const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
        const trusted: Array<{ origin: string; pin: string; requestsBefore: number }> = [];
        const registration = yield* preparePairingRegistration({ pairingUrl: PINNED_LINK }).pipe(
          Effect.provide(
            Layer.merge(layerPinTrust(trusted, calls), layerPairingOnboarding(undefined, calls)),
          ),
        );

        expect(trusted).toEqual([
          { origin: "https://mini.relay.example.test", pin: PIN, requestsBefore: 0 },
        ]);
        expect(registration.profile).toMatchObject({ hostKeyPin: PIN });
      }),
    );

    it.effect("saves no pin on a client that cannot check one", () =>
      Effect.gen(function* () {
        const registration = yield* preparePairingRegistration({ pairingUrl: PINNED_LINK }).pipe(
          Effect.provide(layerPairingOnboarding()),
        );

        expect(registration.profile).not.toHaveProperty("hostKeyPin");
      }),
    );

    it.effect("keeps the pin when the address is edited", () =>
      Effect.gen(function* () {
        const registration = yield* prepareBearerConnectionUpdate({
          input: {
            environmentId: EnvironmentId.make("environment-paired"),
            httpBaseUrl: "https://mini2.relay.example.test",
          },
          entry: pinnedEntry("https://mini.relay.example.test/"),
          credential: Option.some(new BearerConnectionCredential({ token: "bearer-token" })),
        });

        expect(registration.profile).toMatchObject({
          httpBaseUrl: "https://mini2.relay.example.test/",
          hostKeyPin: PIN,
        });
      }),
    );

    it.effect("refuses a plain http address for a pinned environment", () =>
      Effect.gen(function* () {
        const error = yield* prepareBearerConnectionUpdate({
          input: {
            environmentId: EnvironmentId.make("environment-paired"),
            httpBaseUrl: "http://192.168.1.20:3773",
          },
          entry: pinnedEntry("https://mini.relay.example.test/"),
          credential: Option.some(new BearerConnectionCredential({ token: "bearer-token" })),
        }).pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "configuration",
          detail: "This environment checks its host key, so its address must start with https://.",
        });
      }),
    );

    it.effect(
      "trusts hostKeyPin before probing reaches and rejects plain http for a pinned host",
      () =>
        Effect.gen(function* () {
          const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
          const trusted: Array<{ origin: string; pin: string; requestsBefore: number }> = [];
          const testLayer = Layer.fresh(Onboarding.layer).pipe(
            Layer.provide(
              Layer.merge(layerPinTrust(trusted, calls), layerPairingOnboarding(undefined, calls)),
            ),
          );

          const [httpOk, httpsOk] = yield* Effect.gen(function* () {
            const onboarding = yield* Onboarding.ConnectionOnboarding;
            const http = yield* onboarding.reaches({
              host: "http://192.168.1.20:3773",
              environmentId: EnvironmentId.make("environment-paired"),
              hostKeyPin: PIN,
            });
            expect(calls).toHaveLength(0);
            const https = yield* onboarding.reaches({
              host: "https://mini.relay.example.test",
              environmentId: EnvironmentId.make("environment-paired"),
              hostKeyPin: PIN,
            });
            return [http, https] as const;
          }).pipe(Effect.provide(testLayer));

          expect(httpOk).toBe(false);
          expect(httpsOk).toBe(true);
          expect(trusted).toEqual([
            { origin: "https://mini.relay.example.test", pin: PIN, requestsBefore: 0 },
          ]);
        }),
    );
  });
});

describe("pairing directly over T3 Connect", () => {
  const RELAY = new RelayConnectionTarget({
    environmentId: PAIRED_ENVIRONMENT_ID,
    label: "Paired environment",
  });
  const LEARNED_ID = "learned:environment-paired:http://192.168.1.10:3773";
  const LEARNED = {
    target: new BearerConnectionTarget({
      environmentId: PAIRED_ENVIRONMENT_ID,
      label: "Paired environment",
      connectionId: LEARNED_ID,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: LEARNED_ID,
        environmentId: PAIRED_ENVIRONMENT_ID,
        label: "Paired environment",
        httpBaseUrl: "http://192.168.1.10:3773/",
        wsBaseUrl: "ws://192.168.1.10:3773/",
        learned: true,
        authorization: "t3-connect",
      }),
    ),
  };
  // Paired by hand, so its session is not T3 Connect's to hand out.
  const MANUAL = {
    target: new BearerConnectionTarget({
      environmentId: PAIRED_ENVIRONMENT_ID,
      label: "Paired environment",
      connectionId: "bearer:manual",
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: "bearer:manual",
        environmentId: PAIRED_ENVIRONMENT_ID,
        label: "Paired environment",
        httpBaseUrl: "https://paired.example.test/",
        wsBaseUrl: "wss://paired.example.test/",
      }),
    ),
  };
  const descriptor = (environmentId: string, sessionKeyPairing: boolean) => ({
    environmentId: EnvironmentId.make(environmentId),
    label: "Paired environment",
    platform: { os: "linux" as const, arch: "x64" as const },
    serverVersion: "0.0.0-test",
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    capabilities: {
      repositoryIdentity: true,
      accessTokenRenewal: true,
      ...(sessionKeyPairing ? { sessionKeyPairing: true } : {}),
    },
  });

  const run = (options: {
    readonly calls: Array<{ readonly url: string; readonly body: unknown }>;
    readonly registered: Array<ConnectionRegistration>;
    /** The environment the found address answers as. */
    readonly answersAs?: string;
    readonly sessionKeyPairing?: boolean;
    /** The route the live session uses; T3 Connect unless set. */
    readonly activeTarget?: ConnectionTarget;
  }) =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(
        new Map([
          [
            PAIRED_ENVIRONMENT_ID,
            {
              target: RELAY,
              profile: Option.none(),
              alternateRoutes: [LEARNED, MANUAL],
              enabled: true,
            },
          ],
        ]),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: RELAY,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
        prepared: yield* SubscriptionRef.make(
          Option.some<PreparedConnection>({
            environmentId: PAIRED_ENVIRONMENT_ID,
            label: "Paired environment",
            httpBaseUrl: "https://tunnel.example.test/",
            socketUrl: "wss://tunnel.example.test/ws",
            httpAuthorization: null,
            target: options.activeTarget ?? RELAY,
            descriptor: descriptor("environment-paired", options.sessionKeyPairing ?? true),
          }),
        ),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const fetchFn = ((input, init = {}) => {
        const url = String(input);
        const text =
          init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : init.body;
        const body =
          typeof text === "string" && text.startsWith("{") ? JSON.parse(text) : undefined;
        options.calls.push({ url, body });
        if (url.endsWith("/.well-known/t3/environment")) {
          return Promise.resolve(
            Response.json(descriptor(options.answersAs ?? "environment-paired", true)),
          );
        }
        if (url.endsWith("/api/auth/pairing-token")) {
          return Promise.resolve(
            Response.json({
              id: "link-1",
              credential: "bound-code",
              expiresAt: "2030-01-01T00:00:00.000Z",
            }),
          );
        }
        if (url.endsWith("/api/auth/pairing-links/revoke")) {
          return Promise.resolve(Response.json({ revoked: true }));
        }
        if (url.endsWith("/oauth/token")) {
          return Promise.resolve(
            Response.json({
              access_token: "direct-token",
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: "DPoP",
              expires_in: 3600,
              scope: AuthStandardClientScopes.join(" "),
            }),
          );
        }
        return Promise.reject(new Error(`Unexpected request: ${url}`));
      }) satisfies typeof fetch;
      const layer = Onboarding.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerClientPresentation,
            RpcHttp.layerRemoteHttpClient(fetchFn),
            Layer.mock(EnvironmentRegistry.EnvironmentRegistry)({
              entries,
              networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
              run: (_environmentId, effect) =>
                effect.pipe(
                  Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
                ),
              relayGeneration: Effect.succeed(3),
              register: (registration, registerOptions) =>
                Effect.sync(() => {
                  expect(registerOptions?.directPairing).toEqual({
                    generation: 3,
                    routeId: LEARNED_ID,
                  });
                  options.registered.push(registration);
                  return true;
                }),
            }),
            Layer.mock(ClientCapabilities.SshEnvironmentGateway)({}),
            Layer.mock(ConnectionCredentialStore.ConnectionCredentialStore)({}),
          ),
        ),
        Layer.provideMerge(
          Layer.succeed(
            ManagedRelay.ManagedRelayDpopSigner,
            ManagedRelay.ManagedRelayDpopSigner.of({
              thumbprint: Effect.succeed("device-key"),
              createProof: (proof) => Effect.succeed(`proof:${proof.url}`),
            }),
          ),
        ),
      );
      return yield* Onboarding.ConnectionOnboarding.pipe(
        Effect.flatMap((onboarding) =>
          onboarding.pairDirectly({ environmentId: PAIRED_ENVIRONMENT_ID, routeId: LEARNED_ID }),
        ),
        Effect.provide(layer),
      );
    });

  it.effect("saves the found address with a key-bound code, marked as paired over Connect", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly body: unknown }> = [];
      const registered: Array<ConnectionRegistration> = [];
      yield* run({ calls, registered });

      expect(calls.map((call) => call.url)).toEqual([
        "https://tunnel.example.test/api/auth/pairing-token",
        "http://192.168.1.10:3773/.well-known/t3/environment",
        "http://192.168.1.10:3773/oauth/token",
      ]);
      expect(calls[0]?.body).toEqual({ bindToSessionKey: true });
      expect(registered).toHaveLength(1);
      expect(registered[0]).toMatchObject({
        credential: { _tag: "DpopConnectionCredential", accessToken: "direct-token" },
        profile: { httpBaseUrl: "http://192.168.1.10:3773/", pairedOver: "t3-connect" },
      });
      const saved = registered[0];
      assert(saved?._tag === "BearerConnectionRegistration");
      expect(saved.profile).not.toHaveProperty("learned");
      expect(saved.profile).not.toHaveProperty("authorization");
    }),
  );

  it.effect("revokes the unspent code when the address answers as another machine", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly body: unknown }> = [];
      const registered: Array<ConnectionRegistration> = [];
      const error = yield* run({ calls, registered, answersAs: "someone-else" }).pipe(Effect.flip);

      expect(error.message).toContain("different machine");
      expect(calls.map((call) => call.url)).toEqual([
        "https://tunnel.example.test/api/auth/pairing-token",
        "http://192.168.1.10:3773/.well-known/t3/environment",
        "https://tunnel.example.test/api/auth/pairing-links/revoke",
      ]);
      expect(calls[2]?.body).toEqual({ id: "link-1" });
      expect(registered).toEqual([]);
    }),
  );

  it.effect("mints nothing over a session T3 Connect did not issue", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly body: unknown }> = [];
      const registered: Array<ConnectionRegistration> = [];
      const error = yield* run({ calls, registered, activeTarget: MANUAL.target }).pipe(
        Effect.flip,
      );

      expect(error.message).toContain("through T3 Connect");
      expect(calls).toEqual([]);
      expect(registered).toEqual([]);
    }),
  );

  it.effect("mints nothing on a host that cannot bind a code to this device", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly body: unknown }> = [];
      const registered: Array<ConnectionRegistration> = [];
      const error = yield* run({ calls, registered, sessionKeyPairing: false }).pipe(Effect.flip);

      expect(error.message).toContain("Update T3 Code");
      expect(calls).toEqual([]);
      expect(registered).toEqual([]);
    }),
  );
});
