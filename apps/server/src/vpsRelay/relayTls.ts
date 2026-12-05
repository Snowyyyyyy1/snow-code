// @effect-diagnostics nodeBuiltinImport:off - terminates TLS on a raw relay stream for node:http.
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import { displayClientAddress, type RelayRoute, tagRelayRoute } from "./relayRoute.ts";
import { ServerHelloKeyExchangeReader } from "./serverHelloKeyExchange.ts";

/**
 * Wraps a relay stream, already past its assignment line, in a server-side TLS socket that uses
 * this host's own key, and tags it as a relay route. `initial` holds the client bytes that arrived
 * with the assignment line. The wrapper watches the bytes TLS writes only to read the ServerHello.
 */
export const terminateRelayTls = (input: {
  readonly raw: NodeStream.Duplex;
  readonly initial: Uint8Array;
  readonly secureContext: NodeTls.SecureContext;
  readonly clientAddress: string | null;
}): NodeTls.TLSSocket => {
  const { raw } = input;
  const route: RelayRoute = {
    kind: "relay",
    clientAddress: displayClientAddress(input.clientAddress),
    keyExchange: undefined,
  };
  const serverHello = new ServerHelloKeyExchangeReader();
  const stream = new NodeStream.Duplex({
    read() {
      raw.resume();
    },
    write(chunk: Buffer, _encoding, callback) {
      route.keyExchange ??= serverHello.push(chunk);
      raw.write(chunk, callback);
    },
    final(callback) {
      raw.end();
      callback();
    },
    destroy(error, callback) {
      raw.destroy();
      callback(error);
    },
  });
  if (input.initial.length > 0) stream.push(input.initial);
  raw.on("data", (chunk: Buffer) => {
    if (!stream.push(chunk)) raw.pause();
  });
  raw.on("end", () => stream.push(null));
  raw.on("close", () => stream.destroy());
  // `close` follows every error and tears the TLS socket down.
  raw.on("error", () => {});
  const socket = new NodeTls.TLSSocket(stream, {
    isServer: true,
    secureContext: input.secureContext,
    ALPNProtocols: ["http/1.1"],
  });
  tagRelayRoute(socket, route);
  return socket;
};
