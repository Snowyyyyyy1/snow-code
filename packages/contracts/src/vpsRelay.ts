import * as Schema from "effect/Schema";

import { PositiveInt } from "./baseSchemas.ts";

/**
 * Wire contract between a Snow Code host and a self-hosted VPS relay. The relay reads only the SNI:
 * its own name reaches the agent endpoints below; a host's name is spliced byte for byte onto a
 * stream that host opened in advance, so the relay carries only ciphertext for hosts.
 */

/** Every agent request carries `Authorization: SnowRelay <secret>`. The relay stores only SHA-256 of
 * the secret and maps it to exactly one host name, so a secret can never claim another host. */
export const VPS_RELAY_AUTH_SCHEME = "SnowRelay";

/** WebSocket each host keeps open. Relay-to-host frames are {@link VpsRelayControlMessage} JSON. */
export const VPS_RELAY_CONTROL_PATH = "/v1/agent/control";

/**
 * A pooled stream: `GET` with `Connection: Upgrade` and `Upgrade: snow-relay-stream/1`, answered
 * with `101`. It stays idle until the relay assigns a client. The relay then writes one
 * {@link VpsRelayStreamAssignment} JSON line ending in `\n`, followed by the client's raw bytes,
 * starting with its ClientHello. Every later byte, both ways, belongs to that client's TLS session.
 */
export const VPS_RELAY_STREAM_PATH = "/v1/agent/stream";
export const VPS_RELAY_STREAM_PROTOCOL = "snow-relay-stream/1";

export const VpsRelayStreamAssignment = Schema.Struct({
  streamId: Schema.String,
  /** SNI the client sent. Equals the host's registered name. */
  serverName: Schema.String,
  /** Peer address the relay saw. Display only: a relay can lie and proxies rewrite it. */
  clientAddress: Schema.NullOr(Schema.String),
});
export type VpsRelayStreamAssignment = typeof VpsRelayStreamAssignment.Type;

export const VpsRelayControlMessage = Schema.Union([
  /** Clients are waiting and no stream is idle: open `count` more streams. */
  Schema.Struct({ type: Schema.Literal("demand"), count: PositiveInt }),
]);
export type VpsRelayControlMessage = typeof VpsRelayControlMessage.Type;

/**
 * `sha256/` plus unpadded base64url of SHA-256 over the host certificate's DER
 * SubjectPublicKeyInfo. Apps learn it at pairing and accept a host only when its TLS key matches,
 * so neither the relay, DNS, nor any CA can stand in for the host.
 */
export const HOST_KEY_PIN_PREFIX = "sha256/";
export const HostKeyPin = Schema.String.check(Schema.isPattern(/^sha256\/[A-Za-z0-9_-]{43}$/)).pipe(
  Schema.brand("HostKeyPin"),
);
export type HostKeyPin = typeof HostKeyPin.Type;
