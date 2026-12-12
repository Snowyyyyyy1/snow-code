// oxlint-disable effecttsgo/node-builtin-import -- the relay is a plain Node program; Effect only decodes its config.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

const HostName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/),
);
const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const RelayConfigFile = Schema.Struct({
  listen: Schema.Struct({
    host: Schema.String,
    port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
    /** Every connection starts with a PROXY protocol v1 line, as nginx `stream` sends with `proxy_protocol on`. */
    proxyProtocol: Schema.optionalKey(Schema.Boolean),
    /** Optional L7 blind HTTP/WS relay listener behind an outer TLS-terminating proxy (e.g. 127.0.0.1:28444). */
    httpHost: Schema.optionalKey(Schema.String),
    httpPort: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
    ),
  }),
  /** `false` answers the mux upgrade with 400, which sends every host back to the legacy stream pool. */
  mux: Schema.optionalKey(Schema.Boolean),
  /** SNI that reaches the relay's own agent endpoints instead of a host. */
  relayName: HostName,
  /** Paths relative to the config file. */
  tls: Schema.Struct({ certFile: Schema.String, keyFile: Schema.String }),
  /** Held webhooks live here. Omitted means `hooks.sqlite` beside the config file. */
  hooks: Schema.optionalKey(Schema.Struct({ databaseFile: Schema.NonEmptyString })),
  hosts: Schema.Array(Schema.Struct({ name: HostName, secretSha256: Sha256Hex })),
  /** QUIC to hosts, off unless `enabled`. Needs the `snw-relay-quic` binary and UDP on `port`. */
  quic: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      /** UDP port. Omitted means the TCP listen port. */
      port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))),
      binary: Schema.optionalKey(Schema.NonEmptyString),
      congestion: Schema.optionalKey(Schema.Literals(["cubic", "bbr", "newreno"])),
    }),
  ),
});
export type RelayConfigFile = typeof RelayConfigFile.Type;

const decodeConfigFile = Schema.decodeUnknownSync(Schema.fromJsonString(RelayConfigFile));

export interface RelayHostEntry {
  readonly name: string;
  readonly secretSha256: Buffer;
}

export interface RelayIdentity {
  readonly listen: {
    readonly host: string;
    readonly port: number;
    readonly proxyProtocol?: boolean;
    readonly httpHost?: string;
    readonly httpPort?: number;
  };
  readonly mux?: boolean;
  readonly relayName: string;
  readonly tls: { readonly key: Buffer; readonly cert: Buffer };
  /** Absolute path of the SQLite file that holds webhooks no host has acked. */
  readonly hooks: { readonly databaseFile: string };
  readonly hosts: ReadonlyArray<RelayHostEntry>;
  /** Present only when the config turns QUIC on. */
  readonly quic?: {
    readonly port: number;
    readonly binary: string;
    readonly congestion?: "cubic" | "bbr" | "newreno";
  };
}

export const DEFAULT_QUIC_BINARY = "/app/snw-relay-quic";

export const sha256 = (secret: string): Buffer =>
  NodeCrypto.createHash("sha256").update(secret).digest();

export const generateHostSecret = (): string => NodeCrypto.randomBytes(32).toString("base64url");

export const parseRelayConfig = (text: string, configDirectory: string): RelayIdentity => {
  const file = decodeConfigFile(text);
  const names = new Set([file.relayName]);
  const digests = new Set<string>();
  for (const host of file.hosts) {
    if (names.has(host.name))
      throw new Error(`Host name ${host.name} appears twice or equals relayName.`);
    if (digests.has(host.secretSha256))
      throw new Error(`Hosts must not share a secret (${host.name}).`);
    names.add(host.name);
    digests.add(host.secretSha256);
  }
  const read = (path: string) => NodeFS.readFileSync(NodePath.resolve(configDirectory, path));
  return {
    listen: {
      host: file.listen.host,
      port: file.listen.port,
      proxyProtocol: file.listen.proxyProtocol ?? false,
      ...(file.listen.httpHost === undefined ? {} : { httpHost: file.listen.httpHost }),
      ...(file.listen.httpPort === undefined ? {} : { httpPort: file.listen.httpPort }),
    },
    mux: file.mux ?? true,
    relayName: file.relayName,
    tls: { key: read(file.tls.keyFile), cert: read(file.tls.certFile) },
    hooks: {
      databaseFile: NodePath.resolve(configDirectory, file.hooks?.databaseFile ?? "hooks.sqlite"),
    },
    hosts: file.hosts.map((host) => ({
      name: host.name,
      secretSha256: Buffer.from(host.secretSha256, "hex"),
    })),
    ...(file.quic?.enabled
      ? {
          quic: {
            port: file.quic.port ?? file.listen.port,
            binary: file.quic.binary ?? DEFAULT_QUIC_BINARY,
            ...(file.quic.congestion === undefined ? {} : { congestion: file.quic.congestion }),
          },
        }
      : {}),
  };
};

export const loadRelayConfig = (path: string): RelayIdentity =>
  parseRelayConfig(NodeFS.readFileSync(path, "utf8"), NodePath.dirname(path));
