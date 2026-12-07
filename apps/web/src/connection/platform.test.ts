import {
  AuthStandardClientScopes,
  EnvironmentId,
  type DesktopBridge,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
  HostKeyPin,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { afterEach, vi } from "vite-plus/test";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  Wakeups,
} from "@t3tools/client-runtime/connection";
import * as Stream from "effect/Stream";

import {
  canRetainCachedPlatformRegistrationAfterRefreshFailure,
  canReuseCachedPlatformRegistration,
  isRejectedSecondaryBootstrap,
  nextRejectedSecondaryBootstrap,
  prepareDesktopSshEnvironment,
  provisionDesktopSshEnvironment,
  secondaryRegistrationsToRetainAfterTopologyRead,
  layer,
} from "./platform.ts";
import { APP_VERSION } from "../branding.ts";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";

const TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.example.test",
  username: "developer",
  port: 22,
};

const SSH_BOOTSTRAP = {
  target: TARGET,
  httpBaseUrl: "http://127.0.0.1:3201/",
  wsBaseUrl: "ws://127.0.0.1:3201/",
  pairingToken: "abandoned-token",
};

function pendingSetup() {
  let resolve!: (bootstrap: DesktopSshEnvironmentBootstrap) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<DesktopSshEnvironmentBootstrap>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeBridge(
  calls: string[],
  options?: {
    readonly failDescriptor?: boolean;
    readonly savedTokenRejected?: boolean;
    readonly savedTokenPermissions?: ReadonlyArray<string>;
  },
): DesktopBridge {
  return {
    getClientPlatform: () => "linux",
    getLocalEnvironmentEnabled: () => true,
    ensureSshEnvironment: async (
      target: DesktopSshEnvironmentTarget,
      ensureOptions?: { issuePairingToken?: boolean; claimTunnel?: boolean },
    ) => {
      calls.push("ensure");
      return {
        target,
        httpBaseUrl: "http://127.0.0.1:3201/",
        wsBaseUrl: "ws://127.0.0.1:3201/",
        pairingToken: ensureOptions?.issuePairingToken === true ? "pairing-token" : null,
        ...(ensureOptions?.claimTunnel === true ? { tunnelClaim: "claim" } : {}),
      };
    },
    releaseSshTunnelClaim: async (claim: string) => {
      calls.push(`release:${claim}`);
    },
    disconnectSshEnvironment: async () => {
      calls.push("disconnect");
    },
    fetchSshSessionState: async () => {
      calls.push("session");
      return {
        authenticated: options?.savedTokenRejected !== true,
        permissions: options?.savedTokenPermissions ?? AuthStandardClientScopes,
      };
    },
    fetchSshEnvironmentDescriptor: async () => {
      calls.push("descriptor");
      if (options?.failDescriptor === true) {
        throw new Error("descriptor unavailable");
      }
      return {
        environmentId: EnvironmentId.make("environment-ssh"),
        label: "SSH environment",
        platform: {
          os: "linux",
          arch: "x64",
        },
        serverVersion: "0.0.0-test",
        capabilities: {
          repositoryIdentity: true,
        },
      };
    },
    bootstrapSshBearerSession: async () => {
      calls.push("token");
      return {
        access_token: "bearer-token",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3_600,
        scope: AuthStandardClientScopes.join(" "),
      };
    },
  } as unknown as DesktopBridge;
}

describe("desktop SSH pairing", () => {
  it.effect(
    "releases the tunnel without consuming the credential when adding a route to a different machine",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];

        const error = yield* provisionDesktopSshEnvironment(
          makeBridge(calls),
          TARGET,
          EnvironmentId.make("some-other-machine"),
          true,
        ).pipe(Effect.flip);

        expect(error).toMatchObject({ reason: "configuration" });
        expect(calls).toEqual(["ensure", "descriptor", "release:claim"]);
      }),
  );

  it.effect.each(["fetchSshEnvironmentDescriptor"] as const)(
    "releases the tunnel when interrupted during %s",
    (operation) =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const bridge = makeBridge(calls);
        const reached = Promise.withResolvers<void>();
        vi.spyOn(bridge, operation).mockImplementation(() => {
          reached.resolve();
          return new Promise<never>(() => {});
        });
        const pending = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET, undefined, true),
        );
        yield* Effect.promise(() => reached.promise);
        yield* Fiber.interrupt(pending);
        expect(calls.at(-1)).toBe("release:claim");
      }),
  );

  it.effect("exchanges one setup credential after repeated interrupted provisions", () =>
    Effect.gen(function* () {
      const bridge = makeBridge([]);
      const setup = pendingSetup();
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValue(setup.promise);
      const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const interrupted = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(interrupted);
      }

      const retry = yield* Effect.forkChild(provisionDesktopSshEnvironment(bridge, TARGET), {
        startImmediately: true,
      });
      setup.resolve(SSH_BOOTSTRAP);
      const provisioned = yield* Fiber.join(retry);

      expect(provisioned.bearerToken).toBe("bearer-token");
      expect(ensure).toHaveBeenCalledExactlyOnceWith(TARGET, { issuePairingToken: true });
      expect(exchange).toHaveBeenCalledExactlyOnceWith(
        SSH_BOOTSTRAP.httpBaseUrl,
        "abandoned-token",
      );
    }),
  );

  it.effect("starts fresh after an abandoned setup settles in success or failure", () =>
    Effect.gen(function* () {
      for (const outcome of ["success", "failure"]) {
        const bridge = makeBridge([]);
        const setup = pendingSetup();
        const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValueOnce(setup.promise);
        const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
        const interrupted = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(interrupted);
        if (outcome === "success") setup.resolve(SSH_BOOTSTRAP);
        else setup.reject(new Error("remote launch failed"));
        yield* Effect.promise(() =>
          setup.promise.then(
            () => undefined,
            () => undefined,
          ),
        );

        const provisioned = yield* provisionDesktopSshEnvironment(bridge, TARGET);

        expect(provisioned.bearerToken).toBe("bearer-token");
        expect(ensure).toHaveBeenCalledTimes(2);
        expect(exchange).toHaveBeenCalledExactlyOnceWith(
          SSH_BOOTSTRAP.httpBaseUrl,
          "pairing-token",
        );
      }
    }),
  );

  const failPairing = (serverVersion: string, message: string) => {
    const bridge = makeBridge([]);
    const fetchDescriptor = bridge.fetchSshEnvironmentDescriptor;
    vi.spyOn(bridge, "fetchSshEnvironmentDescriptor").mockImplementation(async (url) => ({
      ...(await fetchDescriptor(url)),
      serverVersion,
    }));
    vi.spyOn(bridge, "bootstrapSshBearerSession").mockRejectedValue(new Error(message));
    return provisionDesktopSshEnvironment(bridge, TARGET).pipe(Effect.flip);
  };
  const PAIRING_500 =
    "[ssh_http:500] SSH remote API request failed during bootstrap-bearer-session.";

  it.effect("blocks with both versions when a server on another build rejects pairing", () =>
    Effect.gen(function* () {
      const error = yield* failPairing("0.0.46-nightly.20261004.2652", PAIRING_500);

      expect(error).toBeInstanceOf(ConnectionBlockedError);
      expect(error.detail).toContain("0.0.46-nightly.20261004.2652");
      expect(error.detail).toContain(APP_VERSION);
    }),
  );

  it.effect("keeps retrying pairing failures that are not a version mismatch", () =>
    Effect.gen(function* () {
      expect(yield* failPairing(APP_VERSION, PAIRING_500)).toBeInstanceOf(ConnectionTransientError);
      expect(
        yield* failPairing(
          "0.0.46-nightly.20261004.2652",
          "SSH remote API request failed during bootstrap-bearer-session.",
        ),
      ).toBeInstanceOf(ConnectionTransientError);
    }),
  );

  it.effect("reconnects with the saved token while it holds every standard scope", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const bridge = makeBridge(calls);
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment");
      const prepared = yield* prepareDesktopSshEnvironment(bridge, {
        target: TARGET,
        expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
        bearerToken: "saved-token",
      });

      expect(prepared.bearerToken).toBe("saved-token");
      expect(ensure).toHaveBeenCalledExactlyOnceWith(TARGET, { issuePairingToken: false });
      expect(calls).toEqual(["ensure", "descriptor", "session"]);
    }),
  );

  it.effect("pairs again when the host no longer accepts the saved token", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const prepared = yield* prepareDesktopSshEnvironment(
        makeBridge(calls, { savedTokenRejected: true }),
        {
          target: TARGET,
          expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
          bearerToken: "saved-token",
        },
      );

      expect(prepared.bearerToken).toBe("bearer-token");
      expect(calls).toEqual(["ensure", "descriptor", "session", "ensure", "descriptor", "token"]);
    }),
  );

  it.effect("pairs again when the saved token predates a standard scope", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const prepared = yield* prepareDesktopSshEnvironment(
        makeBridge(calls, {
          savedTokenPermissions: ["orchestration:read", "orchestration:operate"],
        }),
        {
          target: TARGET,
          expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
          bearerToken: "saved-token",
        },
      );

      expect(prepared.bearerToken).toBe("bearer-token");
      expect(calls).toEqual(["ensure", "descriptor", "session", "ensure", "descriptor", "token"]);
    }),
  );

  it.effect("stops before sending the saved token or pairing on a different machine", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const error = yield* prepareDesktopSshEnvironment(makeBridge(calls), {
        target: TARGET,
        expectedEnvironmentId: EnvironmentId.make("some-other-machine"),
        bearerToken: "saved-token",
      }).pipe(Effect.flip);

      expect(error).toMatchObject({ reason: "configuration" });
      expect(calls).toEqual(["ensure", "descriptor"]);
    }),
  );
});

describe("desktop host key pins", () => {
  const hostKeyPin = HostKeyPin.make(`sha256/${"A".repeat(43)}`);
  const hostKeyPinTrust = Effect.serviceOption(ClientCapabilities.HostKeyPinTrust).pipe(
    Effect.provide(layer),
  );

  it.effect("are checked only by a desktop app that can check them", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      expect(Option.isNone(yield* hostKeyPinTrust)).toBe(true);
      vi.stubGlobal("window", { desktopBridge: makeBridge([]) });
      expect(Option.isNone(yield* hostKeyPinTrust)).toBe(true);

      const trustHostKeyPin = vi
        .fn<NonNullable<DesktopBridge["trustHostKeyPin"]>>()
        .mockResolvedValue("trusted");
      vi.stubGlobal("window", { desktopBridge: { ...makeBridge([]), trustHostKeyPin } });
      const trust = Option.getOrThrow(yield* hostKeyPinTrust);
      yield* trust.trust({ origin: "https://relay.example", hostKeyPin });
      expect(trustHostKeyPin).toHaveBeenCalledExactlyOnceWith({
        origin: "https://relay.example",
        hostKeyPin,
      });

      trustHostKeyPin.mockRejectedValueOnce(new Error("refused"));
      const error = yield* trust
        .trust({ origin: "https://relay.example", hostKeyPin })
        .pipe(Effect.flip);
      expect(error).toBeInstanceOf(ConnectionTransientError);

      for (const [result, reason, failureCause] of [
        ["mismatch", "authentication", "host_key_mismatch"],
        ["restart-required", "configuration", "host_key_restart_required"],
        ["hostname-conflict", "configuration", undefined],
      ] as const) {
        trustHostKeyPin.mockResolvedValueOnce(result);
        const blocked = yield* trust
          .trust({ origin: "https://relay.example", hostKeyPin })
          .pipe(Effect.flip);
        expect(blocked).toBeInstanceOf(ConnectionBlockedError);
        expect(blocked).toMatchObject({
          reason,
          ...(failureCause === undefined ? {} : { hop: "device", failureCause }),
        });
      }
    }),
  );

  it.effect("let a user retry check a refused host's key again", () =>
    Effect.gen(function* () {
      const trustHostKeyPin = vi
        .fn<NonNullable<DesktopBridge["trustHostKeyPin"]>>()
        .mockResolvedValue("trusted");
      const recheckHostKeyPins = vi
        .fn<NonNullable<DesktopBridge["recheckHostKeyPins"]>>()
        .mockResolvedValue(undefined);
      vi.stubGlobal("window", {
        desktopBridge: { ...makeBridge([]), trustHostKeyPin, recheckHostKeyPins },
      });
      const trust = Option.getOrThrow(yield* hostKeyPinTrust);
      yield* trust.recheck!;
      expect(recheckHostKeyPins).toHaveBeenCalledOnce();

      // A main process that cannot recheck still lets the retry run.
      recheckHostKeyPins.mockRejectedValueOnce(new Error("gone"));
      yield* trust.recheck!;
    }),
  );
});

describe("desktop connection signals", () => {
  it.effect("turn a wake, an unlock, and a route change into connection wakeups", () =>
    Effect.gen(function* () {
      let emit: ((signal: "resume" | "unlock" | "network-changed") => void) | undefined;
      const subscribed = yield* Deferred.make<void>();
      const unsubscribe = vi.fn();
      const listeners = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
      vi.stubGlobal("document", { ...listeners, visibilityState: "hidden" });
      vi.stubGlobal("window", {
        ...listeners,
        desktopBridge: {
          ...makeBridge([]),
          onConnectionSignal: (listener: typeof emit) => {
            emit = listener;
            Deferred.doneUnsafe(subscribed, Effect.void);
            return unsubscribe;
          },
        },
      });
      const wakeups = yield* Wakeups.ConnectionWakeups.pipe(Effect.provide(layer));
      expect(yield* wakeups.visible!).toBe(false);

      const received = yield* wakeups.changes.pipe(
        Stream.filter((reason) => reason !== "credentials-changed"),
        Stream.take(3),
        Stream.runCollect,
        Effect.forkChild,
      );
      // The merged streams subscribe on their own fibers.
      yield* Deferred.await(subscribed);
      emit!("resume");
      emit!("unlock");
      emit!("network-changed");
      expect(yield* Fiber.join(received)).toEqual([
        "application-active-long",
        "application-active",
        "network-changed",
      ]);
      expect(unsubscribe).toHaveBeenCalledOnce();
    }),
  );
});

describe("desktop-local bearer cache", () => {
  const registration = {} as never;

  it("retains only unexpired secondaries after a topology read failure", () => {
    const valid = {
      expiresAtEpochMs: 20_000,
      signature: "valid-secondary",
      registration,
      refreshAtEpochMs: 15_000,
    };
    const previous = new Map([
      ["valid-secondary", valid],
      [
        "expired-secondary",
        {
          expiresAtEpochMs: 10_000,
          signature: "expired-secondary",
          registration,
          refreshAtEpochMs: 5_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Failure", cause: new Error("IPC unavailable") },
        10_000,
      ),
    ).toEqual(new Map([["valid-secondary", valid]]));
  });

  it("treats a successful empty topology as authoritative removal", () => {
    const previous = new Map([
      [
        "secondary",
        {
          expiresAtEpochMs: 20_000,
          signature: "secondary",
          registration,
          refreshAtEpochMs: 15_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Success", bootstraps: [] },
        10_000,
      ),
    ).toEqual(new Map());
  });
});

describe("rejected desktop-local bootstrap tokens", () => {
  it("retries at once when the token or endpoint changes", () => {
    const rejected = nextRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 0);

    expect(isRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(rejected, "http://b|ws://b|old-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 1)).toBe(false);
    expect(nextRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1).delayMs).toBe(
      60_000,
    );
  });
});

describe("desktop-local bearer cache across token changes", () => {
  it("keeps a live bearer when only the bootstrap token rotates", () => {
    const cached = {
      signature: "http://a|ws://a",
      registration: {} as never,
      expiresAtEpochMs: 20_000,
      refreshAtEpochMs: 15_000,
    };

    expect(canReuseCachedPlatformRegistration(cached, "http://a|ws://a", 10_000)).toBe(true);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, "http://a|ws://a", 16_000),
    ).toBe(true);
    expect(canReuseCachedPlatformRegistration(cached, "http://b|ws://b", 10_000)).toBe(false);
  });
});
