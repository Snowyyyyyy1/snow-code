import * as NodeNet from "node:net";

import type { AuthConnectionKeyExchange } from "@t3tools/contracts";
import { isPublicFaviconHost } from "@t3tools/shared/hostClassification";

/**
 * Marks a connection from the VPS relay ("relay") or a direct iroh peer ("p2p"), keyed by the
 * socket its creator accepted, so no header, address, or peer can forge it. Every tagged
 * connection is remote; its client address is display only.
 */
export interface RelayRoute {
  readonly kind: "relay" | "p2p";
  /** `"e2ee-http"` marks an L7 blind-relayed stream where app-layer E2EE is mandatory. */
  readonly mode?: "tls-splice" | "e2ee-http";
  /** A public address the relay reported, for display. Absent when it sent none or a private one. */
  readonly clientAddress: string | undefined;
  /** Read from the ServerHello this host wrote; set before the TLS handshake finishes. */
  keyExchange: AuthConnectionKeyExchange | undefined;
}

const routes = new WeakMap<object, RelayRoute>();

export const tagRelayRoute = (socket: object, route: RelayRoute): void => {
  routes.set(socket, route);
};

/** The relay route of the socket a request or upgrade arrived on, if it came through the relay. */
export const relayRouteOf = (socket: object | null | undefined): RelayRoute | undefined =>
  socket ? routes.get(socket) : undefined;

/**
 * The relay can claim any address and its view of the client is often a proxy's. A loopback or
 * private claim would read as this machine or its LAN, so only a public address is kept.
 */
export const relayRouteFromRequestSource = (source: unknown): RelayRoute | undefined => {
  if (typeof source !== "object" || source === null || !("socket" in source)) return undefined;
  const socket = source.socket;
  return typeof socket === "object" && socket !== null ? relayRouteOf(socket) : undefined;
};

export const displayClientAddress = (claimed: string | null): string | undefined => {
  const address = claimed?.trim().replace(/^::ffff:/i, "");
  return address && NodeNet.isIP(address) !== 0 && isPublicFaviconHost(address)
    ? address
    : undefined;
};
