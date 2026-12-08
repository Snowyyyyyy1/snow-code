import * as Schema from "effect/Schema";

import { PositiveInt } from "./baseSchemas.ts";

/**
 * Wire contract between a Snow Code host and a self-hosted VPS relay. The relay reads only the SNI
 * and splices a host's clients, as ciphertext, onto a stream assigned to that host. Webhooks arrive
 * on the relay's own name. `infra/vps-relay/README.md` specifies the mux transport in full.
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

/**
 * Multiplexed transport: `GET` {@link VPS_RELAY_STREAM_PATH} with `Upgrade: snow-relay-mux/1`; `101`
 * selects it and `400` lets a host fall back to the legacy pool. Binary frames follow. Flow control
 * is per stream and direction, and only DATA spends credit.
 */
export const VPS_RELAY_MUX_PROTOCOL = "snow-relay-mux/1";

/**
 * A relay that runs its QUIC sidecar adds this header to the `101` it sends a host, on the mux
 * upgrade and on the control WebSocket. The host then dials the endpoint's port over UDP. A missing
 * header, or a value other than {@link VPS_RELAY_QUIC_OFFER}, means TCP only, so an older relay
 * and a newer one with QUIC off look the same to a host.
 */
export const VPS_RELAY_QUIC_HEADER = "x-snow-relay-quic";
export const VPS_RELAY_QUIC_OFFER = "1";

export const VPS_RELAY_MUX_HEADER_BYTES = 9;
/** Header plus this payload fills exactly one 16 KiB TLS record, so a frame never straddles two. */
export const VPS_RELAY_MUX_MAX_DATA_BYTES = 16_375;
export const VPS_RELAY_MUX_MAX_ASSIGNMENT_BYTES = 4_096;
/** Open streams on one link. A host answers SYN beyond this with RST `Refused`. */
export const VPS_RELAY_MUX_MAX_STREAMS = 256;
export const VPS_RELAY_MUX_MAX_LINKS = 2;
export const VPS_RELAY_MUX_INITIAL_WINDOW_BYTES = 262_144;
export const VPS_RELAY_MUX_MAX_CREDIT_BYTES = 2_147_483_647;
export const VPS_RELAY_MUX_PING_BYTES = 8;

export const VpsRelayMuxFrame = {
  /** Relay to host. Payload is {@link VpsRelayStreamAssignment} as UTF-8 JSON. The client's first bytes follow as DATA. */
  Syn: 1,
  /** 1 to {@link VPS_RELAY_MUX_MAX_DATA_BYTES} bytes of the client's TLS session, in order. */
  Data: 2,
  /** Empty. The sender will send no more DATA. The other direction stays open. */
  Fin: 3,
  /** One u32 BE {@link VpsRelayMuxReset} code. Closes both directions and drops buffered bytes. */
  Rst: 4,
  /** One u32 BE credit increment, at least 1. */
  WindowUpdate: 5,
  /** ID zero. Eight opaque bytes. The peer answers Pong at once, ahead of queued DATA. */
  Ping: 6,
  /** ID zero. The Ping payload, echoed. Ping and Pong time the round trip. */
  Pong: 7,
  /** ID zero, empty. The sender opens no more streams. Open streams finish, then the link closes. */
  Drain: 8,
  /** Relay to host. ID zero. One u32 BE count, at least 1, of held webhooks. Pull and ack over HTTPS. */
  HooksPending: 9,
} as const;
export type VpsRelayMuxFrameType = (typeof VpsRelayMuxFrame)[keyof typeof VpsRelayMuxFrame];

/** Unknown codes still reset the stream. */
export const VpsRelayMuxReset = {
  Cancelled: 1,
  Refused: 2,
  Protocol: 3,
  FlowControl: 4,
  IdleTimeout: 5,
} as const;

/**
 * What the relay tells a host about one client. Every transport carries it the same way before the
 * client's own bytes: a JSON line for pooled streams, the SYN payload for mux, and the first
 * message of a stream for any later transport. The first client bytes are always its ClientHello.
 */
export const VpsRelayStreamMode = Schema.Literals(["tls-splice", "raw-http"]);
export type VpsRelayStreamMode = typeof VpsRelayStreamMode.Type;

export const VpsRelayStreamAssignment = Schema.Struct({
  /** Opaque relay-made correlation ID. Not the frame header's numeric stream ID. */
  streamId: Schema.String,
  /** SNI or HTTP Host the client sent. Equals the host's registered name. */
  serverName: Schema.String,
  /** Peer address the relay saw. Display only: a relay can lie and proxies rewrite it. */
  clientAddress: Schema.NullOr(Schema.String),
  /** Omitted means legacy `"tls-splice"`; `"raw-http"` carries L7 E2EE HTTP/WS bytes directly. */
  mode: Schema.optionalKey(VpsRelayStreamMode),
});
export type VpsRelayStreamAssignment = typeof VpsRelayStreamAssignment.Type;

/**
 * Webhook ingress on the relay name: `POST|PUT|PATCH|GET` to
 * `/v1/hooks/:hostName/:rawHookId/:rawToken`, with an optional query. The relay stores the request
 * and answers `202 {"queued":true,"deliveryId"}` whether the host is online or not.
 */
export const VPS_RELAY_HOOK_PATH_PREFIX = "/v1/hooks/";

/** A host lists its held webhooks here, and acks one with `${VPS_RELAY_AGENT_HOOKS_PATH}/<deliveryId>/ack`. */
export const VPS_RELAY_AGENT_HOOKS_PATH = "/v1/agent/hooks";

/** One held webhook. Path segments stay byte-for-byte; the host decodes `hookId` itself. */
export const VpsRelayHeldHook = Schema.Struct({
  deliveryId: Schema.String,
  receivedAt: Schema.String,
  method: Schema.String,
  hookId: Schema.String,
  rawHookId: Schema.String,
  rawToken: Schema.String,
  query: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  bodyBase64: Schema.String,
});
export type VpsRelayHeldHook = typeof VpsRelayHeldHook.Type;

export const VpsRelayHeldHooksPage = Schema.Struct({
  hooks: Schema.Array(VpsRelayHeldHook),
});
export type VpsRelayHeldHooksPage = typeof VpsRelayHeldHooksPage.Type;

export const VpsRelayControlMessage = Schema.Union([
  /** Legacy pool only. Clients are waiting and no stream is idle: open `count` more streams. */
  Schema.Struct({ type: Schema.Literal("demand"), count: PositiveInt }),
  /** `count` webhooks are held for this host. Pull them, then ack each one. Mux sends a HooksPending frame instead. */
  Schema.Struct({ type: Schema.Literal("hooks-pending"), count: PositiveInt }),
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
