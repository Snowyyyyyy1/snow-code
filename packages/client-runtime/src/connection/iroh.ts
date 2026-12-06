import { irohEndpointKey, type IrohDirectStatus } from "@t3tools/contracts";
import { isSharedAddressSpaceHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ClientCapabilities from "../platform/capabilities.ts";
import { IrohConnectionProfile, type ConnectionRoute } from "./catalog.ts";
import { IrohConnectionTarget } from "./model.ts";
import {
  connectionRouteId,
  credentialConnectionId,
  insertRoute,
  IROH_ROUTE_PREFIX,
} from "./routes.ts";

/**
 * How long a connect waits for the forwarder's QUIC connection before it takes another route.
 * The forwarder keeps dialing after that, and the next better-route check moves onto it.
 */
const IROH_WARM_TIMEOUT_MS = 800;

/** What a learner compares to tell whether the host's report changed. */
export const irohStatusKey = (status: IrohDirectStatus | undefined) =>
  status?.state === "online" ? irohEndpointKey(status.endpoint) : (status?.state ?? "off");

function isInsideTailnet(httpBaseUrl: string): boolean {
  try {
    const { hostname } = new URL(httpBaseUrl);
    return isTailnetHost(hostname) || isSharedAddressSpaceHost(hostname);
  } catch {
    return false;
  }
}

/**
 * The credential an iroh route can borrow from the route it was learned over, if any. The route's
 * channel must authenticate the host (TLS, Tailscale, SSH or iroh itself): the learned node id is
 * the pin of every later direct connection, so plain http must neither set nor replace it.
 */
function lendableCredential(route: ConnectionRoute): string | undefined {
  const target = route.target;
  const profile = Option.getOrNull(route.profile);
  switch (target._tag) {
    case "BearerConnectionTarget": {
      // T3 Connect routes hold no credential of their own on this device.
      if (profile?._tag !== "BearerConnectionProfile" || profile.authorization !== undefined) {
        return undefined;
      }
      // The `tailscale` label is a field a plain http report could set, so it counts only for a
      // host that sits inside the tailnet.
      const authenticated =
        profile.httpBaseUrl.startsWith("https:") ||
        (profile.network === "tailscale" && isInsideTailnet(profile.httpBaseUrl));
      return authenticated ? credentialConnectionId(target.connectionId) : undefined;
    }
    case "SshConnectionTarget":
      return target.connectionId;
    case "IrohConnectionTarget":
      return credentialConnectionId(target.connectionId);
    case "PrimaryConnectionTarget":
    case "RelayConnectionTarget":
      return undefined;
  }
}

/**
 * The saved routes after the host reported its direct connection status over `activeRoute`: one
 * iroh route borrowing the active route's credential while the host is online, none once the host
 * turns direct connections off. Null when nothing changes.
 */
export function mergeIrohRoute(input: {
  readonly routes: ReadonlyArray<ConnectionRoute>;
  readonly activeRoute: ConnectionRoute;
  readonly status: IrohDirectStatus | undefined;
}): ReadonlyArray<ConnectionRoute> | null {
  const { routes, activeRoute, status } = input;
  const credential = lendableCredential(activeRoute);
  if (credential === undefined) return null;
  const existing = routes.filter((route) => route.target._tag === "IrohConnectionTarget");
  if (status === undefined) {
    return existing.length === 0
      ? null
      : routes.filter((route) => route.target._tag !== "IrohConnectionTarget");
  }
  if (status.state !== "online") return null;
  const { environmentId, label } = activeRoute.target;
  const connectionId = `${IROH_ROUTE_PREFIX}${environmentId}@${credential}`;
  const current = existing.find((route) => connectionRouteId(route.target) === connectionId);
  const currentProfile = current === undefined ? null : Option.getOrNull(current.profile);
  if (
    existing.length === 1 &&
    currentProfile?._tag === "IrohConnectionProfile" &&
    irohEndpointKey(currentProfile.endpoint) === irohEndpointKey(status.endpoint)
  ) {
    return null;
  }
  const route: ConnectionRoute = {
    target: new IrohConnectionTarget({ environmentId, label, connectionId }),
    profile: Option.some(
      new IrohConnectionProfile({ connectionId, environmentId, label, endpoint: status.endpoint }),
    ),
  };
  return insertRoute(
    routes.filter((candidate) => candidate.target._tag !== "IrohConnectionTarget"),
    route,
  );
}

/**
 * The loopback origin of this device's forwarder to the route's host, once its QUIC connection is
 * up. None on devices without an iroh transport and while the connection is not up yet.
 */
export const irohRouteBaseUrl = Effect.fn("clientRuntime.connection.irohRouteBaseUrl")(function* (
  route: ConnectionRoute,
  timeoutMs: number = IROH_WARM_TIMEOUT_MS,
) {
  const profile = Option.getOrNull(route.profile);
  if (profile?._tag !== "IrohConnectionProfile") return Option.none<string>();
  const transport = yield* Effect.serviceOption(ClientCapabilities.IrohTransport);
  if (Option.isNone(transport)) return Option.none<string>();
  // The transport crosses a process boundary; one that hangs must still leave the route silent.
  return yield* transport.value
    .open({ endpoint: profile.endpoint, timeoutMs })
    .pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.map(Option.flatten));
});

export const socketBaseUrl = (httpBaseUrl: string) => httpBaseUrl.replace(/^http:/, "ws:");
