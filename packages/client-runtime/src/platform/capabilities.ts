import {
  type AuthClientPresentationMetadata,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
  type HostKeyPin,
  type IrohDirectEndpoint,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { ConnectionAttemptError } from "../connection/model.ts";

export interface PreparedSshEnvironment {
  readonly bootstrap: DesktopSshEnvironmentBootstrap;
  readonly bearerToken: string;
}

export interface ProvisionedSshEnvironment extends PreparedSshEnvironment {
  /** Settles the tunnel opened for this add after the save succeeds or fails. */
  readonly finishTunnelClaim?: (retain: boolean) => Effect.Effect<void>;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** Stable for one signed-in session, including same-account token refreshes. */
export interface CloudSessionIdentity {
  readonly accountId: string;
}

export class CloudSession extends Context.Service<
  CloudSession,
  {
    readonly identity: Effect.Effect<Option.Option<CloudSessionIdentity>>;
    readonly clerkToken: Effect.Effect<string, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/platform/capabilities/CloudSession") {}

export class RelayDeviceIdentity extends Context.Service<
  RelayDeviceIdentity,
  {
    readonly deviceId: Effect.Effect<Option.Option<string>, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/platform/capabilities/RelayDeviceIdentity") {}

export class ClientPresentation extends Context.Service<
  ClientPresentation,
  {
    readonly metadata: AuthClientPresentationMetadata;
  }
>()("@t3tools/client-runtime/platform/capabilities/ClientPresentation") {}

export class PrimaryEnvironmentAuth extends Context.Service<
  PrimaryEnvironmentAuth,
  {
    readonly bearerToken: Effect.Effect<Option.Option<string>, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/platform/capabilities/PrimaryEnvironmentAuth") {}

export class SshEnvironmentGateway extends Context.Service<
  SshEnvironmentGateway,
  {
    /**
     * With `expectedEnvironmentId`, a server that is a different machine fails
     * before its one-time pairing credential is spent.
     */
    readonly provision: (
      target: DesktopSshEnvironmentTarget,
      expectedEnvironmentId?: EnvironmentId,
    ) => Effect.Effect<ProvisionedSshEnvironment, ConnectionAttemptError>;
    /**
     * Starts or reuses the remote server for a saved connection. Returns
     * `bearerToken`, the token this client saved from an earlier pairing, while
     * the host still accepts it with the standard scopes, and pairs again only
     * when it does not, so a reconnect adds no session on the host.
     */
    readonly prepare: (input: {
      readonly connectionId: string;
      readonly expectedEnvironmentId: EnvironmentId;
      readonly target: DesktopSshEnvironmentTarget;
      readonly bearerToken?: string;
    }) => Effect.Effect<PreparedSshEnvironment, ConnectionAttemptError>;
    readonly disconnect: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/platform/capabilities/SshEnvironmentGateway") {}

/**
 * Makes this device's transport accept `origin` only when its TLS key matches `hostKeyPin`,
 * replacing any earlier pin for that origin. Absent on browsers, which can only check CA
 * certificates; a pinned environment then refuses to connect rather than skip the check.
 */
export class HostKeyPinTrust extends Context.Service<
  HostKeyPinTrust,
  {
    readonly trust: (input: {
      readonly origin: string;
      readonly hostKeyPin: HostKeyPin;
    }) => Effect.Effect<void, ConnectionAttemptError>;
    /**
     * Whether a pin covers only its origin's host and port. A transport that pins a whole hostname
     * (Chromium checks certificates by hostname) must not learn a pinned LAN route: the pin would
     * also govern every other service on that address.
     */
    readonly pinsEachPort: boolean;
    /**
     * Lets the next connection check a host whose key was refused again. A transport that keeps
     * refusing a host until it restarts implements this; an explicit user retry calls it.
     */
    readonly recheck?: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/platform/capabilities/HostKeyPinTrust") {}

/**
 * This device's iroh forwarder: a loopback listener whose every connection becomes one QUIC stream
 * to the host's pinned node. Absent on browsers, which cannot send raw UDP, so iroh routes stay
 * unused there and connections take the host's HTTPS and WebSocket routes.
 */
export class IrohTransport extends Context.Service<
  IrohTransport,
  {
    /**
     * Starts the forwarder for `endpoint`, or reuses a running one, and answers its loopback
     * origin once the QUIC connection is up. Answers none when it is not up within `timeoutMs`;
     * the forwarder keeps dialing in the background, so a later check can still use it.
     */
    readonly open: (input: {
      readonly endpoint: IrohDirectEndpoint;
      readonly timeoutMs: number;
    }) => Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/client-runtime/platform/capabilities/IrohTransport") {}
