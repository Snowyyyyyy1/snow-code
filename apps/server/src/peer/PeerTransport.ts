// oxlint-disable effecttsgo/node-builtin-import -- Gate Node HTTP and WebSocket requests on the TLS peer key.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { type HostKeyPin, PeerLinkError } from "@t3tools/contracts";
import { randomBytes, webCryptoAead } from "@t3tools/shared/e2ee/crypto";
import {
  createClientHandshake,
  deriveHttpRequestKeys,
  finishClientHandshake,
  type E2eeHandshakeResponse,
} from "@t3tools/shared/e2ee/handshake";
import {
  E2eeHttpChunkDecoder,
  encryptHttpChunks,
  formatE2eeHttpHeader,
  parseHttpHeaderJson,
  type E2eeHttpRequestHeader,
  type E2eeHttpResponseHeader,
} from "@t3tools/shared/e2ee/httpTunnel";
import {
  E2EE_HANDSHAKE_PATH,
  E2EE_HTTP_CONTENT_TYPE,
  E2EE_HTTP_HEADER,
  E2EE_HTTP_TUNNEL_PATH,
  E2EE_REQ_NONCE_BYTES,
  E2eeDirection,
  E2eeError,
  type E2eeHandshakeSuite,
  concatBytes,
  fromBase64Url,
  utf8ToBytes,
} from "@t3tools/shared/e2ee/protocol";
import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export interface PeerE2eeKey {
  readonly environmentId: string;
  readonly deviceKeyId: Uint8Array;
  readonly deviceKeyIdB64u: string;
  readonly deviceKey: Uint8Array;
  readonly suite?: E2eeHandshakeSuite;
}

const E2EE_PLAINTEXT_BYPASS_PATHS = new Set([
  "/.well-known/t3/environment",
  "/healthz",
  E2EE_HANDSHAKE_PATH,
  E2EE_HTTP_TUNNEL_PATH,
]);

class HostKeyPinMismatch extends Schema.TaggedError<HostKeyPinMismatch>()(
  "HostKeyPinMismatch",
  {},
) {}

/**
 * The E2EE tunnel's own refusal of a request it could not open. The peer's
 * routes never reach it, and their refusals carry `error`, not `code`.
 */
const TunnelRefusal = Schema.Struct({
  code: Schema.Literals(["unknown_device", "auth_failed", "replay", "clock_skew"]),
});
export type TunnelRefusal = typeof TunnelRefusal.Type;
export const decodeTunnelRefusal = Schema.decodeUnknownOption(TunnelRefusal);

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

const toTransportError = (
  request: HttpClientRequest.HttpClientRequest,
  cause: unknown,
): HttpClientError.HttpClientError =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, cause }),
  });

const readRequestBody = (
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<
  { readonly bytes?: Uint8Array; readonly contentType?: string },
  HttpClientError.HttpClientError
> => {
  const body = request.body;
  switch (body._tag) {
    case "Empty":
      return Effect.succeed({});
    case "Uint8Array":
      return Effect.succeed({ bytes: body.body, contentType: body.contentType });
    case "Stream":
      return Stream.runCollect(
        Stream.mapError(body.stream, (cause) => toTransportError(request, cause)),
      ).pipe(
        Effect.map((chunks) => ({
          bytes: concatBytes(...chunks),
          contentType: body.contentType,
        })),
      );
    case "FormData":
      return Effect.tryPromise({
        try: async () => {
          const res = new Response(body.formData);
          const contentType = res.headers.get("content-type") ?? undefined;
          const bytes = new Uint8Array(await res.arrayBuffer());
          return {
            bytes,
            ...(contentType === undefined ? {} : { contentType }),
          };
        },
        catch: (cause) => toTransportError(request, cause),
      });
    case "Raw":
      return Effect.tryPromise({
        try: async () => {
          const raw = body.body;
          if (raw === undefined || raw === null) {
            return body.contentType === undefined ? {} : { contentType: body.contentType };
          }
          if (raw instanceof Uint8Array) {
            return {
              bytes: raw,
              ...(body.contentType === undefined ? {} : { contentType: body.contentType }),
            };
          }
          if (typeof raw === "string") {
            return {
              bytes: utf8ToBytes(raw),
              ...(body.contentType === undefined ? {} : { contentType: body.contentType }),
            };
          }
          if (raw instanceof ArrayBuffer) {
            return {
              bytes: new Uint8Array(raw),
              ...(body.contentType === undefined ? {} : { contentType: body.contentType }),
            };
          }
          const bytes = new Uint8Array(
            await new Response(raw as ConstructorParameters<typeof Response>[0]).arrayBuffer(),
          );
          return {
            bytes,
            ...(body.contentType === undefined ? {} : { contentType: body.contentType }),
          };
        },
        catch: (cause) => toTransportError(request, cause),
      });
  }
};

const wrapWithE2ee = (
  baseClient: HttpClient.HttpClient,
  origin: string,
  e2ee: PeerE2eeKey,
): HttpClient.HttpClient =>
  HttpClient.makeWith<never, never, HttpClientError.HttpClientError, never>(
    (prepared) =>
      Effect.flatMap(prepared, (request) =>
        Effect.gen(function* () {
          const parsedUrl = Option.getOrUndefined(HttpClientRequest.toUrl(request));
          if (parsedUrl === undefined || parsedUrl.origin !== origin) {
            return yield* new HttpClientError.HttpClientError({
              reason: new HttpClientError.InvalidUrlError({ request }),
            });
          }
          if (E2EE_PLAINTEXT_BYPASS_PATHS.has(parsedUrl.pathname)) {
            return yield* baseClient.execute(request);
          }

          const { bytes: bodyBytes, contentType } = yield* readRequestBody(request);
          const reqNonce = randomBytes(E2EE_REQ_NONCE_BYTES);
          const { requestKey, responseKey } = deriveHttpRequestKeys({
            deviceKey: e2ee.deviceKey,
            deviceKeyId: e2ee.deviceKeyId,
            environmentId: e2ee.environmentId,
            reqNonce,
          });
          const e2eeHeader = formatE2eeHttpHeader({
            deviceKey: e2ee.deviceKey,
            deviceKeyId: e2ee.deviceKeyId,
            reqNonce,
          });

          const innerHeaders: Record<string, string> = {};
          for (const [name, value] of Object.entries(request.headers)) {
            innerHeaders[name.toLowerCase()] = value;
          }
          if (innerHeaders["content-type"] === undefined && contentType !== undefined) {
            innerHeaders["content-type"] = contentType;
          }
          if (innerHeaders.host === undefined) {
            innerHeaders.host = parsedUrl.host;
          }
          const innerHeader: E2eeHttpRequestHeader = {
            method: request.method.toUpperCase(),
            path: `${parsedUrl.pathname}${parsedUrl.search}`,
            headers: innerHeaders,
          };

          const encryptedPayload = yield* Effect.tryPromise({
            try: async () => {
              const encryptedChunks: Array<Uint8Array> = [];
              for await (const chunk of encryptHttpChunks({
                key: requestKey,
                reqNonce,
                direction: E2eeDirection.ClientToServer,
                header: innerHeader,
                ...(bodyBytes !== undefined && bodyBytes.byteLength > 0
                  ? { body: [bodyBytes] }
                  : {}),
                aead: webCryptoAead,
              })) {
                encryptedChunks.push(chunk);
              }
              return concatBytes(...encryptedChunks);
            },
            catch: (cause) => toTransportError(request, cause),
          });

          const tunnelUrl = new URL(E2EE_HTTP_TUNNEL_PATH, origin).toString();
          const outerRes = yield* baseClient.execute(
            HttpClientRequest.post(tunnelUrl).pipe(
              HttpClientRequest.setHeaders({
                [E2EE_HTTP_HEADER]: e2eeHeader,
              }),
              HttpClientRequest.setBody(
                HttpBody.uint8Array(encryptedPayload, E2EE_HTTP_CONTENT_TYPE),
              ),
            ),
          );

          const outerContentType = (outerRes.headers["content-type"] ?? "").toLowerCase();
          if (!outerContentType.startsWith(E2EE_HTTP_CONTENT_TYPE)) {
            return outerRes;
          }

          const outerReadable = yield* Stream.toReadableStreamEffect(outerRes.stream);
          const reader = outerReadable.getReader();
          const decoder = new E2eeHttpChunkDecoder({
            key: responseKey,
            reqNonce,
            direction: E2eeDirection.ServerToClient,
            aead: webCryptoAead,
          });

          const { responseHeader, initialBodyParts, finished } = yield* Effect.tryPromise({
            try: async () => {
              let header: E2eeHttpResponseHeader | undefined;
              const initial: Array<Uint8Array> = [];
              let done = false;
              while (header === undefined) {
                const read = await reader.read();
                if (read.done) {
                  done = true;
                  break;
                }
                if (!read.value || read.value.byteLength === 0) continue;
                const decoded = await decoder.push(read.value);
                for (const chunk of decoded) {
                  if (chunk.isHeader) {
                    header = parseHttpHeaderJson<E2eeHttpResponseHeader>(chunk.plaintext);
                  } else if (chunk.plaintext.byteLength > 0) {
                    initial.push(chunk.plaintext);
                  }
                }
              }
              if (done) {
                decoder.finish();
                reader.releaseLock();
              }
              if (header === undefined) {
                throw new E2eeError("invalid_format", "Missing E2EE HTTP response header chunk.");
              }
              return { responseHeader: header, initialBodyParts: initial, finished: done };
            },
            catch: (cause) => {
              void reader.cancel().catch(() => {});
              return toTransportError(request, cause);
            },
          });

          const outHeaders = new Headers();
          for (const [name, value] of Object.entries(responseHeader.headers)) {
            if (Array.isArray(value)) {
              for (const item of value) outHeaders.append(name, item);
            } else if (typeof value === "string") {
              outHeaders.set(name, value);
            }
          }

          const status = responseHeader.status;
          if (status === 204 || status === 304) {
            if (!finished) {
              void reader.cancel().catch(() => {});
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(null, {
                status,
                ...(responseHeader.statusText !== undefined
                  ? { statusText: responseHeader.statusText }
                  : {}),
                headers: outHeaders,
              }),
            );
          }

          const decryptedStream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (initialBodyParts.length > 0) {
                for (const part of initialBodyParts.splice(0, initialBodyParts.length)) {
                  controller.enqueue(part);
                }
                if (finished) {
                  controller.close();
                }
                return;
              }
              if (finished) {
                controller.close();
                return;
              }
              try {
                while (true) {
                  const read = await reader.read();
                  if (read.done) {
                    decoder.finish();
                    reader.releaseLock();
                    controller.close();
                    return;
                  }
                  if (!read.value || read.value.byteLength === 0) continue;
                  const decoded = await decoder.push(read.value);
                  let emitted = false;
                  for (const chunk of decoded) {
                    if (!chunk.isHeader && chunk.plaintext.byteLength > 0) {
                      controller.enqueue(chunk.plaintext);
                      emitted = true;
                    }
                  }
                  if (emitted) return;
                }
              } catch (cause) {
                reader.releaseLock();
                controller.error(cause);
              }
            },
            cancel() {
              if (!finished) {
                return reader.cancel();
              }
              return Promise.resolve();
            },
          });

          return HttpClientResponse.fromWeb(
            request,
            new Response(decryptedStream, {
              status,
              ...(responseHeader.statusText !== undefined
                ? { statusText: responseHeader.statusText }
                : {}),
              headers: outHeaders,
            }),
          );
        }),
      ),
    Effect.succeed,
  );

export const performPeerE2eeHandshake = Effect.fn("PeerTransport.performPeerE2eeHandshake")(
  function* (
    baseClient: HttpClient.HttpClient,
    origin: string,
    input: {
      readonly pairingToken: string;
      readonly pairingSecret: string;
      readonly environmentId: string;
    },
  ): Effect.fn.Return<PeerE2eeKey, PeerLinkError> {
    const secretBytes = yield* Effect.try({
      try: () => fromBase64Url(input.pairingSecret),
      catch: () =>
        new PeerLinkError({
          reason: "pairing_rejected",
          message: "The pairing link has an invalid E2EE secret.",
        }),
    });
    const { request, state } = createClientHandshake({
      pairingToken: input.pairingToken,
      pairingSecret: secretBytes,
      environmentId: input.environmentId,
    });
    const endpoint = new URL(E2EE_HANDSHAKE_PATH, origin).toString();
    const response = yield* baseClient
      .execute(HttpClientRequest.post(endpoint).pipe(HttpClientRequest.bodyJsonUnsafe(request)))
      .pipe(
        Effect.mapError((error) =>
          isPinMismatch(error)
            ? pinFailure(origin)
            : new PeerLinkError({
                reason: "unreachable",
                message: `${origin} stopped answering during the E2EE handshake.`,
                cause: error,
              }),
        ),
      );
    if (response.status < 200 || response.status >= 300) {
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `${origin} rejected the E2EE handshake (HTTP ${response.status}). Check the pairing link and try again.`,
      });
    }
    const parsed = (yield* response.json.pipe(
      Effect.mapError(
        (cause) =>
          new PeerLinkError({
            reason: "incompatible",
            message: `${origin} answered the E2EE handshake in an unreadable format.`,
            cause,
          }),
      ),
    )) as Partial<E2eeHandshakeResponse>;
    if (
      typeof parsed.serverEphemeralPub !== "string" ||
      typeof parsed.serverNonce !== "string" ||
      typeof parsed.deviceKeyId !== "string" ||
      typeof parsed.serverProof !== "string"
    ) {
      return yield* new PeerLinkError({
        reason: "incompatible",
        message: `${origin} answered the E2EE handshake with a malformed payload.`,
      });
    }
    const derived = yield* Effect.try({
      try: () =>
        finishClientHandshake({
          state,
          response: parsed as E2eeHandshakeResponse,
        }),
      catch: (cause) =>
        new PeerLinkError({
          reason: "pairing_rejected",
          message: `${origin} failed E2EE handshake verification.`,
          cause,
        }),
    });
    return {
      environmentId: input.environmentId,
      deviceKeyId: derived.deviceKeyId,
      deviceKeyIdB64u: derived.deviceKeyIdB64u,
      deviceKey: derived.deviceKey,
      suite: derived.suite,
    };
  },
);

export const httpClientFor = (
  fallback: HttpClient.HttpClient,
  origin: string,
  pin: HostKeyPin | undefined,
  e2ee?: PeerE2eeKey,
): Effect.Effect<HttpClient.HttpClient> => {
  const baseEffect: Effect.Effect<HttpClient.HttpClient> =
    pin === undefined
      ? Effect.succeed(fallback)
      : NodeHttpClient.makeNodeHttp.pipe(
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
  return e2ee === undefined
    ? baseEffect
    : Effect.map(baseEffect, (client) => wrapWithE2ee(client, origin, e2ee));
};
