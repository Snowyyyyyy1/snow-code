// @effect-diagnostics nodeBuiltinImport:off -- Gate Node HTTP and WebSocket requests on the TLS peer key.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { type HostKeyPin, PeerLinkError } from "@t3tools/contracts";
import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";

class HostKeyPinMismatch extends Schema.TaggedError<HostKeyPinMismatch>()(
  "HostKeyPinMismatch",
  {},
) {}

export const pinFailure = (origin: string) =>
  new PeerLinkError({
    reason: "pairing_rejected",
    message: `${origin} presented a different host key. Link it again with a new pairing link.`,
  });

const isMismatchCause = Schema.is(HostKeyPinMismatch);

export const isPinMismatch = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 6; depth++) {
    if (isMismatchCause(current)) return true;
    if (!Predicate.hasProperty(current, "cause")) return false;
    current = current.cause;
  }
  return false;
};

export class PinnedHttpsAgent extends NodeHttps.Agent {
  readonly #pin: HostKeyPin;

  constructor(pin: HostKeyPin) {
    super({ keepAlive: true, maxCachedSessions: 0 });
    this.#pin = pin;
  }

  override createConnection(
    options: Parameters<NodeHttps.Agent["createConnection"]>[0],
    callback?: (error: Error | null, socket: NodeStream.Duplex) => void,
  ): undefined {
    const host = (options.host ?? options.hostname ?? "").replace(/^\[|\]$/g, "");
    const socket = NodeTls.connect({
      host,
      port: Number(options.port ?? 443),
      ...(NodeNet.isIP(host) === 0 ? { servername: host } : {}),
      minVersion: "TLSv1.3",
      ALPNProtocols: ["http/1.1"],
      rejectUnauthorized: false,
    });
    const fail = (error: Error) => {
      socket.off("error", fail);
      socket.off("timeout", onTimeout);
      socket.destroy();
      callback?.(error, socket);
    };
    const onTimeout = () => fail(new Error("Peer TLS handshake timed out."));
    socket.setTimeout(10_000, onTimeout);
    socket.once("error", fail);
    // HTTP gets the socket only after the handshake. No TLS session is supplied for resumption.
    socket.once("secureConnect", () => {
      socket.off("error", fail);
      socket.off("timeout", onTimeout);
      socket.setTimeout(0);
      const certificate = socket.getPeerCertificate();
      const presented = certificate.raw
        ? hostKeyPinFromSpkiDer(
            new NodeCrypto.X509Certificate(certificate.raw).publicKey.export({
              type: "spki",
              format: "der",
            }),
          )
        : undefined;
      if (presented !== this.#pin) {
        fail(new HostKeyPinMismatch({}));
        return;
      }
      callback?.(null, socket);
    });
    return undefined;
  }
}

const pinnedAgents = new Map<string, PinnedHttpsAgent>();

const pinnedAgentFor = (origin: string, pin: HostKeyPin) => {
  const key = `${origin}\n${pin}`;
  const existing = pinnedAgents.get(key);
  if (existing !== undefined) return existing;
  const agent = new PinnedHttpsAgent(pin);
  pinnedAgents.set(key, agent);
  return agent;
};

export const httpClientFor = (
  fallback: HttpClient.HttpClient,
  origin: string,
  pin: HostKeyPin | undefined,
): Effect.Effect<HttpClient.HttpClient> => {
  if (pin === undefined) return Effect.succeed(fallback);
  return NodeHttpClient.makeNodeHttp.pipe(
    Effect.provideServiceEffect(
      NodeHttpClient.HttpAgent,
      Effect.sync(() => ({ http: NodeHttp.globalAgent, https: pinnedAgentFor(origin, pin) })),
    ),
    Effect.map((client) =>
      // Validate the final URL after HttpApiClient has applied its base URL.
      HttpClient.makeWith<never, never, HttpClientError.HttpClientError, never>(
        (prepared) =>
          Effect.flatMap(prepared, (request) =>
            origin.startsWith("https://") && URL.parse(request.url)?.origin === origin
              ? client.execute(request)
              : Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.InvalidUrlError({ request }),
                  }),
                ),
          ),
        Effect.succeed,
      ),
    ),
  );
};
