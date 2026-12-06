import * as Schema from "effect/Schema";

/**
 * Direct P2P over iroh: clients dial the host's node id (a public key) through its self-hosted
 * relay, and QUIC's TLS proves the answering node holds that key. The streams carry the same
 * HTTP and WebSocket bytes as every other route, so the host's bearer auth applies unchanged.
 */

/** An iroh node id: the hex Ed25519 public key a client pins and dials. */
export const IrohNodeId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).pipe(
  Schema.brand("IrohNodeId"),
);
export type IrohNodeId = typeof IrohNodeId.Type;

export const IROH_RELAY_TOKEN_PATTERN = /^[!-~]{1,1024}$/;

/** An https origin, or plain http on loopback for a local `iroh-relay --dev`. */
export const IROH_RELAY_URL_PATTERN =
  /^(?:https:\/\/[^/?#\\\s@]+|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?)\/?$/i;

/** A literal IPv4 or IPv6 address. The sidecar parses it again and rejects anything else. */
export const IROH_RELAY_ADDRESS_PATTERN = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]*:[0-9a-f:.]*)$/i;

/** A self-hosted iroh relay. Its `access.shared_token`, when set, admits only this host's clients. */
export const IrohRelay = Schema.Struct({
  url: Schema.String.check(Schema.isMaxLength(2048), Schema.isPattern(IROH_RELAY_URL_PATTERN)),
  token: Schema.optionalKey(Schema.String.check(Schema.isPattern(IROH_RELAY_TOKEN_PATTERN))),
  /**
   * The relay's real IP addresses. Set, they answer every lookup of the relay's name, so a proxy
   * that answers DNS with fake IPs (Clash or Surge Fake-IP) cannot break address discovery.
   */
  addresses: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(IROH_RELAY_ADDRESS_PATTERN))).check(
      Schema.isMaxLength(4),
    ),
  ),
});
export type IrohRelay = typeof IrohRelay.Type;

/** Where paired apps dial this host: the node id they pin and the relays that introduce them. */
export const IrohDirectEndpoint = Schema.Struct({
  nodeId: IrohNodeId,
  relays: Schema.Array(IrohRelay),
});
export type IrohDirectEndpoint = typeof IrohDirectEndpoint.Type;

/** Equal for two endpoints exactly when a forwarder to one also serves the other. */
export const irohEndpointKey = (endpoint: IrohDirectEndpoint) =>
  JSON.stringify([
    endpoint.nodeId,
    endpoint.relays.map((relay) => [relay.url, relay.token ?? "", relay.addresses ?? []]),
  ]);

export const IrohDirectProblem = Schema.Literals(["binary-missing", "start-failed"]);
export type IrohDirectProblem = typeof IrohDirectProblem.Type;

/** What keeps enabled direct connections off on this server. */
export const IrohDirectBlocker = Schema.Literals(["private-network-only", "managed-policy"]);
export type IrohDirectBlocker = typeof IrohDirectBlocker.Type;

export const IrohDirectStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("blocked"), blockedBy: IrohDirectBlocker }),
  Schema.Struct({ state: Schema.Literal("starting") }),
  Schema.Struct({
    state: Schema.Literal("online"),
    endpoint: IrohDirectEndpoint,
    /** Whether the host holds a connection to its relay, which new clients need to find it. */
    relayConnected: Schema.Boolean,
  }),
  Schema.Struct({ state: Schema.Literal("failed"), problem: IrohDirectProblem }),
]);
export type IrohDirectStatus = typeof IrohDirectStatus.Type;
