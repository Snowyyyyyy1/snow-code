// @effect-diagnostics nodeBuiltinImport:off -- Effect has no TLS dialer or X.509 parser; pinning needs both.
import * as NodeCrypto from "node:crypto";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import { HostKeyPin } from "@t3tools/contracts";
import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import * as Schema from "effect/Schema";

/** The pin of a certificate's key. A Node peer certificate's `pubkey` is the raw EC point, not the SPKI. */
export const hostKeyPinOfCertificate = (certificate: NodeCrypto.X509Certificate): HostKeyPin =>
  hostKeyPinFromSpkiDer(
    new Uint8Array(certificate.publicKey.export({ type: "spki", format: "der" })),
  );

/** The pin of a PEM certificate's key, or null when it cannot be read. */
export const hostKeyPinOfPem = (certificatePem: string): HostKeyPin | null => {
  try {
    return hostKeyPinOfCertificate(new NodeCrypto.X509Certificate(certificatePem));
  } catch {
    return null;
  }
};

export class HostKeyPinMismatchError extends Schema.TaggedError<HostKeyPinMismatchError>()(
  "HostKeyPinMismatchError",
  {
    host: Schema.String,
    hostKeyPin: HostKeyPin,
    presentedKeyPin: Schema.NullOr(HostKeyPin),
  },
) {
  override get message(): string {
    return `${this.host} presented a TLS key other than the one paired with it.`;
  }
}

/**
 * Dials TLS and hands the socket over only after the host's key matched, so not one byte is
 * written to an impostor. The chain is not checked (the pin replaces it), and no session is
 * resumed, because a resumed session presents no certificate to check.
 */
const connectPinned = (
  options: { readonly host: string; readonly port: number; readonly servername?: string },
  hostKeyPin: HostKeyPin,
  callback: (error: Error | null, socket: NodeStream.Duplex) => void,
): void => {
  const socket = NodeTls.connect({
    host: options.host,
    port: options.port,
    ...(options.servername ? { servername: options.servername } : {}),
    minVersion: "TLSv1.3",
    ALPNProtocols: ["http/1.1"],
    rejectUnauthorized: false,
  });
  const fail = (error: Error) => {
    socket.destroy();
    callback(error, socket);
  };
  socket.once("error", fail);
  socket.once("secureConnect", () => {
    socket.off("error", fail);
    const certificate = socket.getPeerX509Certificate();
    const presentedKeyPin = certificate === undefined ? null : hostKeyPinOfCertificate(certificate);
    if (presentedKeyPin !== hostKeyPin) {
      fail(new HostKeyPinMismatchError({ host: options.host, hostKeyPin, presentedKeyPin }));
      return;
    }
    callback(null, socket);
  });
};

/** An https agent whose every connection must present the pinned key. */
export class PinnedHttpsAgent extends NodeHttps.Agent {
  readonly hostKeyPin: HostKeyPin;

  constructor(hostKeyPin: HostKeyPin, options?: NodeHttps.AgentOptions) {
    super({ ...options, maxCachedSessions: 0 });
    this.hostKeyPin = hostKeyPin;
  }

  override createConnection(
    options: Parameters<NodeHttps.Agent["createConnection"]>[0],
    callback?: (error: Error | null, socket: NodeStream.Duplex) => void,
  ): undefined {
    const host = (options.host ?? options.hostname ?? "").replace(/^\[|\]$/g, "");
    // The relay routes by SNI, so a name always goes out, as Node's own https agent sends it.
    const servername = NodeNet.isIP(host) === 0 ? host : undefined;
    connectPinned(
      { host, port: Number(options.port ?? 443), ...(servername ? { servername } : {}) },
      this.hostKeyPin,
      callback ?? (() => undefined),
    );
    return undefined;
  }
}
