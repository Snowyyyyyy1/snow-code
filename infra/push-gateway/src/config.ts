// oxlint-disable effecttsgo/node-builtin-import -- the gateway is a plain Node program; Effect only decodes its config.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

import type { ApnsAuthKey } from "./apns.ts";

const Label = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,62}$/));
const AppleId = Schema.String.check(Schema.isPattern(/^[A-Z0-9]{10}$/));
const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const PushGatewayConfigFile = Schema.Struct({
  listen: Schema.Struct({
    host: Schema.String,
    port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  }),
  apns: Schema.Struct({
    teamId: AppleId,
    keyId: AppleId,
    /** The .p8 Auth Key. Relative paths start at the config file's directory. */
    keyFile: Schema.NonEmptyString,
  }),
  /** Apps this gateway pushes to. A host cannot address any other topic. */
  bundleIds: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  /** Which trust group owns each phone. Omitted means `device-groups.json` beside the config file. */
  deviceGroupsFile: Schema.optionalKey(Schema.NonEmptyString),
  /** Live Activity device tokens per trust group. Omitted means `live-activity-devices.json` beside `deviceGroupsFile`. */
  liveActivityDevicesFile: Schema.optionalKey(Schema.NonEmptyString),
  /** Each host belongs to one trust group; hosts of one group share that group's phones. */
  hosts: Schema.Array(Schema.Struct({ name: Label, group: Label, tokenSha256: Sha256Hex })),
});
export type PushGatewayConfigFile = typeof PushGatewayConfigFile.Type;

const decodeConfigFile = Schema.decodeUnknownSync(Schema.fromJsonString(PushGatewayConfigFile));

export interface GatewayHost {
  readonly name: string;
  readonly group: string;
  readonly tokenSha256: Buffer;
}

export interface GatewayConfig {
  readonly listen: { readonly host: string; readonly port: number };
  readonly apnsKey: ApnsAuthKey;
  readonly bundleIds: ReadonlySet<string>;
  readonly deviceGroupsFile: string;
  readonly liveActivityDevicesFile: string;
  readonly hosts: ReadonlyArray<GatewayHost>;
}

export const sha256 = (token: string): Buffer =>
  NodeCrypto.createHash("sha256").update(token).digest();

export const generateHostToken = (): string => NodeCrypto.randomBytes(32).toString("base64url");

export function parseGatewayConfig(
  text: string,
  configDirectory: string,
  readKey: (path: string) => string,
): GatewayConfig {
  const file = decodeConfigFile(text);
  const names = new Set<string>();
  const digests = new Set<string>();
  for (const host of file.hosts) {
    if (names.has(host.name)) throw new Error(`Host "${host.name}" appears twice.`);
    if (digests.has(host.tokenSha256)) throw new Error(`Hosts share a token: "${host.name}".`);
    names.add(host.name);
    digests.add(host.tokenSha256);
  }
  const resolve = (path: string) => NodePath.resolve(configDirectory, path);
  const deviceGroupsFile = resolve(file.deviceGroupsFile ?? "device-groups.json");
  return {
    listen: file.listen,
    apnsKey: {
      teamId: file.apns.teamId,
      keyId: file.apns.keyId,
      privateKeyPem: readKey(resolve(file.apns.keyFile)),
    },
    bundleIds: new Set(file.bundleIds),
    deviceGroupsFile,
    liveActivityDevicesFile: file.liveActivityDevicesFile
      ? resolve(file.liveActivityDevicesFile)
      : NodePath.resolve(NodePath.dirname(deviceGroupsFile), "live-activity-devices.json"),
    hosts: file.hosts.map((host) => ({
      name: host.name,
      group: host.group,
      tokenSha256: Buffer.from(host.tokenSha256, "hex"),
    })),
  };
}

export const loadGatewayConfig = (path: string): GatewayConfig =>
  parseGatewayConfig(NodeFS.readFileSync(path, "utf8"), NodePath.dirname(path), (keyPath) =>
    NodeFS.readFileSync(keyPath, "utf8"),
  );
