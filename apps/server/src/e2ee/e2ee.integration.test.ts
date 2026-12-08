// @effect-diagnostics nodeBuiltinImport:off - exercises full Node HTTP/WS + SQLite + L7 blind relay E2EE integration.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  VPS_RELAY_AUTH_SCHEME,
  VPS_RELAY_MUX_PROTOCOL,
  VPS_RELAY_STREAM_PATH,
  VpsRelayStreamAssignment,
} from "@t3tools/contracts";
import { randomBytes } from "@t3tools/shared/e2ee/crypto";
import { E2eeWsChannel, encodeWsInitFrame } from "@t3tools/shared/e2ee/frames";
import {
  createClientHandshake,
  deriveHttpRequestKeys,
  deriveWsSessionKeys,
  finishClientHandshake,
  generatePairingSecret,
  type E2eeHandshakeResponse,
} from "@t3tools/shared/e2ee/handshake";
import {
  decryptHttpMessage,
  encryptHttpMessage,
  formatE2eeHttpHeader,
  type E2eeHttpRequestHeader,
  type E2eeHttpResponseHeader,
} from "@t3tools/shared/e2ee/httpTunnel";
import {
  E2EE_HANDSHAKE_PATH,
  E2EE_HTTP_CONTENT_TYPE,
  E2EE_HTTP_HEADER,
  E2EE_HTTP_TUNNEL_PATH,
  E2eeDirection,
  bytesToUtf8,
  fromBase64Url,
  toBase64Url,
  utf8ToBytes,
} from "@t3tools/shared/e2ee/protocol";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { MuxSession } from "@t3tools/shared/relayMux";
import { resolveRemotePairingTarget, setE2eePairingSecretOnUrl } from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";

import { startRelay } from "../../../../infra/vps-relay/src/relay.ts";
import { TEST_IDENTITIES } from "../../../../infra/vps-relay/test/certificates.ts";
import {
  agentUpgrade,
  relayAuthorization,
  SECRETS,
} from "../../../../infra/vps-relay/test/harness.ts";
import { createE2eeFetch } from "../../../../packages/client-runtime/src/e2ee/e2eeFetch.ts";
import { performClientE2eeHandshake } from "../../../../packages/client-runtime/src/e2ee/e2eeHandshake.ts";
import { makeE2eeClientKeyStore } from "../../../../packages/client-runtime/src/e2ee/e2eeKeyStore.ts";
import { withClientE2eeSocket } from "../../../../packages/client-runtime/src/e2ee/e2eeSocket.ts";
import { tagRelayRoute } from "../vpsRelay/relayRoute.ts";
import * as E2eeKeyStore from "./E2eeKeyStore.ts";
import { attachE2eeHttpInterceptor } from "./e2eeHttpInterceptor.ts";
import { withE2eeSocket } from "./e2eeWsWrapper.ts";

const decodeAssignment = Schema.decodeUnknownSync(Schema.fromJsonString(VpsRelayStreamAssignment));
const MINI = TEST_IDENTITIES.mini;
const ENVIRONMENT_ID = "env-e2ee-integration-test";

const sha256 = (value: string): Buffer => NodeCrypto.createHash("sha256").update(value).digest();

/** Minimal Effect Socket.Socket adapter over a `ws` WebSocket for integration testing `withE2eeSocket`. */
const effectSocketFromWs = (ws: NodeWS.WebSocket): Socket.Socket => {
  const queue: Array<string | Uint8Array> = [];
  let closed = false;
  let notify: (() => void) | undefined;

  ws.on("message", (data, isBinary) => {
    const item = isBinary ? new Uint8Array(data as Buffer) : String(data);
    queue.push(item);
    const cb = notify;
    notify = undefined;
    cb?.();
  });
  ws.once("close", () => {
    closed = true;
    const cb = notify;
    notify = undefined;
    cb?.();
  });

  return Socket.make({
    reader: Effect.succeed({
      upgrade: () => Effect.void,
      pull: Effect.callback<
        readonly [string | Uint8Array, ...(string | Uint8Array)[]],
        Socket.SocketError
      >((resume) => {
        const drain = () => {
          if (queue.length > 0) {
            const items = queue.splice(0, queue.length);
            resume(Effect.succeed(items as [string | Uint8Array, ...(string | Uint8Array)[]]));
            return;
          }
          if (closed) {
            resume(
              Effect.fail(
                new Socket.SocketError({
                  reason: new Socket.SocketCloseError({ code: 1000 }),
                }),
              ),
            );
            return;
          }
          notify = drain;
        };
        drain();
      }),
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Effect.callback<void, Socket.SocketError>((resume) => {
          if (chunk instanceof Socket.CloseEvent) {
            ws.close(chunk.code, chunk.reason);
            resume(Effect.void);
            return;
          }
          const payload = typeof chunk === "string" ? chunk : Buffer.from(chunk);
          ws.send(payload, { binary: typeof chunk !== "string" }, (error) => {
            if (error) {
              resume(
                Effect.fail(
                  new Socket.SocketError({
                    reason: new Socket.SocketWriteError({ cause: error }),
                  }),
                ),
              );
            } else {
              resume(Effect.void);
            }
          });
        }),
      writeAll: (chunks) =>
        Effect.forEach(
          chunks,
          (chunk) =>
            Effect.callback<void, Socket.SocketError>((resume) => {
              if (chunk instanceof Socket.CloseEvent) {
                ws.close(chunk.code, chunk.reason);
                resume(Effect.void);
                return;
              }
              const payload = typeof chunk === "string" ? chunk : Buffer.from(chunk);
              ws.send(payload, { binary: typeof chunk !== "string" }, (error) => {
                if (error) {
                  resume(
                    Effect.fail(
                      new Socket.SocketError({
                        reason: new Socket.SocketWriteError({ cause: error }),
                      }),
                    ),
                  );
                } else {
                  resume(Effect.void);
                }
              });
            }),
          { discard: true },
        ),
    }),
  });
};

const httpRequest = (options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array | string;
}): Promise<{
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Buffer;
}> =>
  new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.end(typeof options.body === "string" ? options.body : Buffer.from(options.body));
    } else {
      req.end();
    }
  });

describe("E2EE Phase 1 end-to-end integration", () => {
  const testLayer = E2eeKeyStore.layer.pipe(
    Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

  it.layer(testLayer)((it) => {
    it.effect(
      "completes QR 1-RTT pairing, 0-RTT HTTP/WS over L7 blind relay, MITM/replay rejection, and zero-knowledge wire check",
      () =>
        Effect.gen(function* () {
          const keyStore = yield* E2eeKeyStore.E2eeKeyStore;
          const bridge = E2eeKeyStore.createE2eeHttpBridge();
          yield* E2eeKeyStore.bindHttpBridge(bridge, ENVIRONMENT_ID);
          const mitmSecret = generatePairingSecret();
          const mitmToken = "pair-mitm-token";
          yield* keyStore.storePairingSecret({
            pairingToken: mitmToken,
            pairingSecret: mitmSecret,
            expiresAt: "2099-01-01T00:00:00.000Z",
          });
          const pairingSecret = generatePairingSecret();
          const pairingToken = "pair-real-token";
          yield* keyStore.storePairingSecret({
            pairingToken,
            pairingSecret,
            expiresAt: "2099-01-01T00:00:00.000Z",
          });
          const wsConnections = yield* Queue.unbounded<NodeWS.WebSocket>();
          yield* Effect.gen(function* () {
            while (true) {
              const ws = yield* Queue.take(wsConnections);
              const e2eeSocket = withE2eeSocket(effectSocketFromWs(ws), {
                environmentId: ENVIRONMENT_ID,
                getDeviceKey: keyStore.getDeviceKey,
                replayWindow: keyStore.replayWindow,
              });
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const reader = yield* e2eeSocket.reader;
                  const writer = yield* e2eeSocket.writer;
                  while (true) {
                    const batch = yield* reader.pull;
                    for (const frame of batch) {
                      yield* writer.write(
                        `echo:${typeof frame === "string" ? frame : bytesToUtf8(frame)}`,
                      );
                    }
                  }
                }).pipe(
                  Effect.catch(() =>
                    Effect.sync(() => {
                      ws.close(1008, "e2ee_error");
                    }),
                  ),
                ),
              ).pipe(Effect.forkScoped);
            }
          }).pipe(Effect.forkScoped);

          const derivedDeviceKeyId = yield* Effect.promise(async () => {
            // Host HTTP + WS server with E2EE HTTP interceptor and E2EE WS wrapper.
            const hostServer = attachE2eeHttpInterceptor(
              NodeHttp.createServer((req, res) => {
                if (req.url === "/healthz") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(JSON.stringify({ ok: true }));
                  return;
                }
                if (req.url === "/.well-known/t3/environment") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(JSON.stringify({ environmentId: ENVIRONMENT_ID }));
                  return;
                }
                const chunks: Array<Buffer> = [];
                req.on("data", (chunk: Buffer) => chunks.push(chunk));
                req.on("end", () => {
                  const payload = Buffer.concat(chunks);
                  res.writeHead(200, {
                    "content-type": "application/octet-stream",
                    "x-echo-method": req.method ?? "",
                    "x-echo-url": req.url ?? "",
                  });
                  res.end(payload);
                });
              }),
              bridge,
            );

            const wss = new NodeWS.WebSocketServer({ noServer: true });
            hostServer.on("upgrade", (req, socket, head) => {
              const url = new URL(req.url ?? "/", "http://localhost");
              if (url.pathname !== "/ws") {
                socket.destroy();
                return;
              }
              if (url.searchParams.get("e2ee") !== "1") {
                socket.end("HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n");
                return;
              }
              wss.handleUpgrade(req, socket, head, (ws) => {
                Queue.offerUnsafe(wsConnections, ws);
              });
            });

            await new Promise<void>((resolve) => hostServer.listen(0, "127.0.0.1", resolve));
            const directPort = (hostServer.address() as NodeNet.AddressInfo).port;

            // Start L7 blind relay and attach host MuxSession.
            const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snow-e2ee-e2e-"));
            const relay = await startRelay({
              listen: { host: "127.0.0.1", port: 0, httpHost: "127.0.0.1", httpPort: 0 },
              relayName: TEST_IDENTITIES.relay.name,
              tls: {
                key: Buffer.from(TEST_IDENTITIES.relay.key),
                cert: Buffer.from(TEST_IDENTITIES.relay.cert),
              },
              hooks: { databaseFile: NodePath.join(tmpDir, "hooks.sqlite") },
              hosts: [{ name: MINI.name, secretSha256: sha256(SECRETS.mini) }],
              log: () => {},
            });

            const upgrade = await agentUpgrade(
              relay.port,
              VPS_RELAY_STREAM_PATH,
              relayAuthorization(SECRETS.mini),
              VPS_RELAY_MUX_PROTOCOL,
            );
            if (upgrade.status !== 101 || !("socket" in upgrade)) {
              throw new Error(`Expected mux 101, got ${upgrade.status}`);
            }

            const session = new MuxSession({
              socket: upgrade.socket,
              role: "host",
              onClose: () => {},
              onStream: (stream, bytes) => {
                const assignment = decodeAssignment(bytes.toString("utf8"));
                if (assignment.mode === "raw-http") {
                  tagRelayRoute(stream, {
                    kind: "relay",
                    mode: "e2ee-http",
                    clientAddress: undefined,
                    keyExchange: undefined,
                  });
                  hostServer.emit("connection", stream);
                }
              },
            });

            // Wire-tap proxy in front of relay.httpPort to inspect exact bytes the relay sees.
            const relayObservedBytes: Array<Buffer> = [];
            const wireTap = NodeNet.createServer((clientSock) => {
              const relaySock = NodeNet.connect(relay.httpPort!, "127.0.0.1");
              clientSock.on("data", (chunk) => {
                relayObservedBytes.push(Buffer.from(chunk));
                relaySock.write(chunk);
              });
              relaySock.on("data", (chunk) => {
                relayObservedBytes.push(Buffer.from(chunk));
                clientSock.write(chunk);
              });
              clientSock.on("end", () => relaySock.end());
              relaySock.on("end", () => clientSock.end());
              clientSock.on("error", () => relaySock.destroy());
              relaySock.on("error", () => clientSock.destroy());
            });
            await new Promise<void>((resolve) => wireTap.listen(0, "127.0.0.1", resolve));
            const tapPort = (wireTap.address() as NodeNet.AddressInfo).port;

            try {
              // 1. Fail-closed: plaintext business route over L7 relay -> 426; whitelist -> 200; direct plaintext -> 200.
              const blocked = await httpRequest({
                port: tapPort,
                method: "GET",
                path: "/api/projects",
                headers: { host: MINI.name },
              });
              expect(blocked.status).toBe(426);
              expect(JSON.parse(blocked.body.toString("utf8"))).toMatchObject({
                code: "e2ee_required",
              });

              const health = await httpRequest({
                port: tapPort,
                method: "GET",
                path: "/healthz",
                headers: { host: MINI.name },
              });
              expect(health.status).toBe(200);

              const directPlain = await httpRequest({
                port: directPort,
                method: "GET",
                path: "/api/projects",
              });
              expect(directPlain.status).toBe(200);

              // 2. MITM handshake attempt with tampered clientEphemeralPub -> 401.
              const mitmAttempt = createClientHandshake({
                pairingToken: mitmToken,
                pairingSecret: mitmSecret,
                environmentId: ENVIRONMENT_ID,
              });
              const mitmRes = await httpRequest({
                port: tapPort,
                method: "POST",
                path: E2EE_HANDSHAKE_PATH,
                headers: { host: MINI.name, "content-type": "application/json" },
                body: JSON.stringify({
                  ...mitmAttempt.request,
                  clientEphemeralPub: toBase64Url(randomBytes(32)),
                }),
              });
              expect(mitmRes.status).toBe(401);

              // 3. Legitimate QR #fragment 1-RTT pairing handshake -> K_dev persisted in SQLite.
              const qrUrl = setE2eePairingSecretOnUrl(
                new URL(`https://${MINI.name}/#token=${pairingToken}`),
                toBase64Url(pairingSecret),
              );
              const parsedTarget = resolveRemotePairingTarget({ pairingUrl: qrUrl.toString() });
              expect(parsedTarget.e2eePairingSecret).toBe(toBase64Url(pairingSecret));

              const clientHs = createClientHandshake({
                pairingToken: parsedTarget.credential,
                pairingSecret: fromBase64Url(parsedTarget.e2eePairingSecret!),
                environmentId: ENVIRONMENT_ID,
              });
              const hsRes = await httpRequest({
                port: tapPort,
                method: "POST",
                path: E2EE_HANDSHAKE_PATH,
                headers: { host: MINI.name, "content-type": "application/json" },
                body: JSON.stringify(clientHs.request),
              });
              expect(hsRes.status).toBe(200);
              const serverHsResponse = JSON.parse(
                hsRes.body.toString("utf8"),
              ) as E2eeHandshakeResponse;
              const derived = finishClientHandshake({
                state: clientHs.state,
                response: serverHsResponse,
              });

              // Re-using consumed pairingToken fails with 401.
              const reusedRes = await httpRequest({
                port: tapPort,
                method: "POST",
                path: E2EE_HANDSHAKE_PATH,
                headers: { host: MINI.name, "content-type": "application/json" },
                body: JSON.stringify(clientHs.request),
              });
              expect(reusedRes.status).toBe(401);

              // Verify K_dev is persisted in SQLite.
              const storedKey = await bridge.getRuntime()!.getDeviceKey(derived.deviceKeyIdB64u);
              expect(storedKey).toEqual(derived.deviceKey);

              // 4. 0-RTT encrypted HTTP with 200 KiB chunked payload + relay zero-knowledge check.
              relayObservedBytes.length = 0;
              const largeBody = new Uint8Array(200 * 1024 + 777);
              const secretMarker = "SUPER_SECRET_ATTACHMENT_MARKER_9911";
              largeBody.set(utf8ToBytes(secretMarker), 0);
              for (let i = secretMarker.length; i < largeBody.byteLength; i += 1) {
                largeBody[i] = (i * 17 + 3) & 0xff;
              }

              const reqNonce = randomBytes(16);
              const { requestKey, responseKey } = deriveHttpRequestKeys({
                deviceKey: derived.deviceKey,
                deviceKeyId: derived.deviceKeyId,
                environmentId: ENVIRONMENT_ID,
                reqNonce,
              });
              const e2eeHeader = formatE2eeHttpHeader({
                deviceKey: derived.deviceKey,
                deviceKeyId: derived.deviceKeyId,
                reqNonce,
              });
              const innerReqHeader: E2eeHttpRequestHeader = {
                method: "POST",
                path: "/api/attachments/upload?name=confidential-design.bin",
                headers: { "content-type": "application/octet-stream" },
              };
              const encryptedReqBody = await encryptHttpMessage({
                key: requestKey,
                reqNonce,
                direction: E2eeDirection.ClientToServer,
                header: innerReqHeader,
                body: largeBody,
              });

              const httpRes = await httpRequest({
                port: tapPort,
                method: "POST",
                path: E2EE_HTTP_TUNNEL_PATH,
                headers: {
                  host: MINI.name,
                  "content-type": E2EE_HTTP_CONTENT_TYPE,
                  [E2EE_HTTP_HEADER]: e2eeHeader,
                },
                body: encryptedReqBody,
              });
              expect(httpRes.status).toBe(200);

              const decryptedRes = await decryptHttpMessage<E2eeHttpResponseHeader>({
                key: responseKey,
                reqNonce,
                direction: E2eeDirection.ServerToClient,
                ciphertext: new Uint8Array(httpRes.body),
              });
              expect(decryptedRes.header.status).toBe(200);
              expect(decryptedRes.header.headers["x-echo-method"]).toBe("POST");
              expect(decryptedRes.header.headers["x-echo-url"]).toBe(
                "/api/attachments/upload?name=confidential-design.bin",
              );
              expect(decryptedRes.body).toEqual(largeBody);

              // Zero-knowledge assertion: relay saw ONLY /_e2ee/v1/http and zero inner path/plaintext.
              const wireTranscript = Buffer.concat(relayObservedBytes).toString("latin1");
              expect(wireTranscript).toContain(`POST ${E2EE_HTTP_TUNNEL_PATH}`);
              expect(wireTranscript).not.toContain("/api/attachments/upload");
              expect(wireTranscript).not.toContain("confidential-design.bin");
              expect(wireTranscript).not.toContain(secretMarker);

              // Replaying the exact same encrypted HTTP request is rejected with 401.
              const replayHttpRes = await httpRequest({
                port: tapPort,
                method: "POST",
                path: E2EE_HTTP_TUNNEL_PATH,
                headers: {
                  host: MINI.name,
                  "content-type": E2EE_HTTP_CONTENT_TYPE,
                  [E2EE_HTTP_HEADER]: e2eeHeader,
                },
                body: encryptedReqBody,
              });
              expect(replayHttpRes.status).toBe(401);
              expect(JSON.parse(replayHttpRes.body.toString("utf8"))).toMatchObject({
                code: "replay",
              });

              // 5. 0-RTT encrypted WebSocket over L7 relay + 0-RTT reconnect + Init replay rejection.
              const runWsRoundTrip = async (
                connNonce: Uint8Array,
                message: string,
              ): Promise<string> => {
                const wsKeys = deriveWsSessionKeys({
                  deviceKey: derived.deviceKey,
                  deviceKeyId: derived.deviceKeyId,
                  environmentId: ENVIRONMENT_ID,
                  connNonce,
                });
                const clientChannel = new E2eeWsChannel({ role: "client", ...wsKeys });
                const initFrame = encodeWsInitFrame({
                  deviceKey: derived.deviceKey,
                  deviceKeyId: derived.deviceKeyId,
                  connNonce,
                });
                const dataFrame = await clientChannel.seal(utf8ToBytes(message));

                return new Promise<string>((resolve, reject) => {
                  const ws = new NodeWS.WebSocket(`ws://127.0.0.1:${tapPort}/ws?e2ee=1`, {
                    headers: { host: MINI.name },
                  });
                  ws.once("open", () => {
                    // True 0-RTT: send Init + seq=0 back-to-back without waiting for a server reply.
                    ws.send(Buffer.from(initFrame), { binary: true });
                    ws.send(Buffer.from(dataFrame), { binary: true });
                  });
                  ws.once("message", (raw) => {
                    void clientChannel
                      .open(new Uint8Array(raw as Buffer))
                      .then((opened) => {
                        ws.close();
                        resolve(bytesToUtf8(opened.plaintext));
                      })
                      .catch(reject);
                  });
                  ws.once("close", (code) => {
                    if (code !== 1000 && code !== 1005) {
                      reject(new Error(`WS closed with code ${String(code)}`));
                    }
                  });
                  ws.once("error", reject);
                });
              };

              const firstConnNonce = randomBytes(16);
              expect(await runWsRoundTrip(firstConnNonce, "hello-0rtt-1")).toBe(
                "echo:hello-0rtt-1",
              );

              // 0-RTT reconnect with fresh connNonce succeeds.
              const secondConnNonce = randomBytes(16);
              expect(await runWsRoundTrip(secondConnNonce, "hello-0rtt-2")).toBe(
                "echo:hello-0rtt-2",
              );

              // Replaying firstConnNonce is rejected by server replay window.
              await expect(runWsRoundTrip(firstConnNonce, "replayed")).rejects.toThrow(/1008/);

              expect(VPS_RELAY_AUTH_SCHEME).toBe("SnowRelay");
              return derived.deviceKeyIdB64u;
            } finally {
              wireTap.close();
              session.close();
              wss.close();
              hostServer.close();
              await relay.close();
              NodeFS.rmSync(tmpDir, { recursive: true, force: true });
            }
          });
          yield* keyStore.revokeDeviceKey(derivedDeviceKeyId);
          expect(Option.isNone(yield* keyStore.getDeviceKey(derivedDeviceKeyId))).toBe(true);
        }),
    );

    it.effect(
      "runs client-runtime E2EE (handshake + e2eeFetch + withClientE2eeSocket) end-to-end through L7 blind relay to server E2EE",
      () =>
        Effect.gen(function* () {
          const keyStore = yield* E2eeKeyStore.E2eeKeyStore;
          const bridge = E2eeKeyStore.createE2eeHttpBridge();
          yield* E2eeKeyStore.bindHttpBridge(bridge, ENVIRONMENT_ID);
          const pairingSecret = generatePairingSecret();
          const pairingToken = "pair-client-runtime-e2e";
          yield* keyStore.storePairingSecret({
            pairingToken,
            pairingSecret,
            expiresAt: "2099-01-01T00:00:00.000Z",
          });

          const wsConnections = yield* Queue.unbounded<NodeWS.WebSocket>();
          yield* Effect.gen(function* () {
            while (true) {
              const ws = yield* Queue.take(wsConnections);
              const e2eeSocket = withE2eeSocket(effectSocketFromWs(ws), {
                environmentId: ENVIRONMENT_ID,
                getDeviceKey: keyStore.getDeviceKey,
                replayWindow: keyStore.replayWindow,
              });
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const reader = yield* e2eeSocket.reader;
                  const writer = yield* e2eeSocket.writer;
                  while (true) {
                    const batch = yield* reader.pull;
                    for (const frame of batch) {
                      yield* writer.write(
                        `srv:${typeof frame === "string" ? frame : bytesToUtf8(frame)}`,
                      );
                    }
                  }
                }).pipe(
                  Effect.catch(() =>
                    Effect.sync(() => {
                      ws.close(1008, "e2ee_error");
                    }),
                  ),
                ),
              ).pipe(Effect.forkScoped);
            }
          }).pipe(Effect.forkScoped);

          const hostServer = attachE2eeHttpInterceptor(
            NodeHttp.createServer((req, res) => {
              const chunks: Array<Buffer> = [];
              req.on("data", (chunk: Buffer) => chunks.push(chunk));
              req.on("end", () => {
                res.writeHead(200, {
                  "content-type": "application/octet-stream",
                  "x-received-path": req.url ?? "",
                });
                res.end(Buffer.concat(chunks));
              });
            }),
            bridge,
          );
          const wss = new NodeWS.WebSocketServer({ noServer: true });
          hostServer.on("upgrade", (req, socket, head) => {
            wss.handleUpgrade(req, socket, head, (ws) => {
              Queue.offerUnsafe(wsConnections, ws);
            });
          });

          const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "snow-e2ee-p2-"));
          const relay = yield* Effect.promise(() =>
            startRelay({
              listen: { host: "127.0.0.1", port: 0, httpHost: "127.0.0.1", httpPort: 0 },
              relayName: TEST_IDENTITIES.relay.name,
              tls: {
                key: Buffer.from(TEST_IDENTITIES.relay.key),
                cert: Buffer.from(TEST_IDENTITIES.relay.cert),
              },
              hooks: { databaseFile: NodePath.join(tmpDir, "hooks.sqlite") },
              hosts: [{ name: MINI.name, secretSha256: sha256(SECRETS.mini) }],
              log: () => {},
            }),
          );
          const upgrade = yield* Effect.promise(() =>
            agentUpgrade(
              relay.port,
              VPS_RELAY_STREAM_PATH,
              relayAuthorization(SECRETS.mini),
              VPS_RELAY_MUX_PROTOCOL,
            ),
          );
          if (upgrade.status !== 101 || !("socket" in upgrade)) {
            throw new Error(`Expected mux 101, got ${upgrade.status}`);
          }
          const session = new MuxSession({
            socket: upgrade.socket,
            role: "host",
            onClose: () => {},
            onStream: (stream, bytes) => {
              const assignment = decodeAssignment(bytes.toString("utf8"));
              if (assignment.mode === "raw-http") {
                tagRelayRoute(stream, {
                  kind: "relay",
                  mode: "e2ee-http",
                  clientAddress: undefined,
                  keyExchange: undefined,
                });
                hostServer.emit("connection", stream);
              }
            },
          });

          // Fetch adapter that sends requests to relay.httpPort with `Host: mini.snow.test`.
          const relayFetch: typeof globalThis.fetch = async (input, init) => {
            const url = new URL(
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url,
            );
            const headers: Record<string, string> = { host: MINI.name };
            if (init?.headers) {
              new Headers(init.headers).forEach((value, key) => {
                headers[key] = value;
              });
            }
            const bodyBuf =
              init?.body === undefined || init.body === null
                ? undefined
                : typeof init.body === "string"
                  ? init.body
                  : init.body instanceof Uint8Array
                    ? init.body
                    : new Uint8Array(await new Response(init.body).arrayBuffer());
            const reply = await httpRequest({
              port: relay.httpPort!,
              method: init?.method ?? "GET",
              path: `${url.pathname}${url.search}`,
              headers,
              ...(bodyBuf !== undefined ? { body: bodyBuf } : {}),
            });
            const outHeaders = new Headers();
            for (const [k, v] of Object.entries(reply.headers)) {
              if (Array.isArray(v)) {
                for (const item of v) outHeaders.append(k, item);
              } else if (typeof v === "string") {
                outHeaders.set(k, v);
              }
            }
            return new Response(new Uint8Array(reply.body), {
              status: reply.status,
              headers: outHeaders,
            });
          };

          const backing = new Map<string, string>();
          const clientStore = makeE2eeClientKeyStore({
            getItem: (k) => backing.get(k) ?? null,
            setItem: (k, v) => {
              backing.set(k, v);
            },
            removeItem: (k) => {
              backing.delete(k);
            },
          });

          try {
            // 1. Client-runtime 1-RTT handshake over L7 relay
            const clientKey = yield* Effect.promise(() =>
              performClientE2eeHandshake({
                httpBaseUrl: `https://${MINI.name}/`,
                pairingToken,
                pairingSecret: toBase64Url(pairingSecret),
                environmentId: ENVIRONMENT_ID,
                fetchFn: relayFetch,
              }),
            );
            yield* clientStore.save(clientKey);
            yield* clientStore.bindOrigin(`https://${MINI.name}/`, ENVIRONMENT_ID);

            // 2. Client-runtime e2eeFetch with 140 KiB payload over L7 relay
            const e2eeFetch = createE2eeFetch(relayFetch, {
              resolveKey: clientStore.resolveByOrigin,
              aead: clientStore.aead,
            });
            const bigPayload = new Uint8Array(140 * 1024 + 99);
            for (let i = 0; i < bigPayload.byteLength; i += 1) {
              bigPayload[i] = (i * 23 + 11) & 0xff;
            }
            const httpRes = yield* Effect.promise(() =>
              e2eeFetch(`https://${MINI.name}/api/files/sync?chunked=1`, {
                method: "POST",
                headers: { "content-type": "application/octet-stream" },
                body: bigPayload,
              }),
            );
            expect(httpRes.status).toBe(200);
            expect(httpRes.headers.get("x-received-path")).toBe("/api/files/sync?chunked=1");
            const echoedBytes = new Uint8Array(yield* Effect.promise(() => httpRes.arrayBuffer()));
            expect(echoedBytes).toEqual(bigPayload);

            // 3. Client-runtime withClientE2eeSocket 0-RTT WS over L7 relay -> server withE2eeSocket
            const clientWs = yield* Effect.promise(
              () =>
                new Promise<NodeWS.WebSocket>((resolve, reject) => {
                  const ws = new NodeWS.WebSocket(`ws://127.0.0.1:${relay.httpPort!}/ws?e2ee=1`, {
                    headers: { host: MINI.name },
                  });
                  ws.once("open", () => resolve(ws));
                  ws.once("error", reject);
                }),
            );
            const clientSocket = withClientE2eeSocket(effectSocketFromWs(clientWs), {
              key: clientKey,
            });
            const reply = yield* Effect.scoped(
              Effect.gen(function* () {
                const writer = yield* clientSocket.writer;
                const reader = yield* clientSocket.reader;
                yield* writer.write("phase2-client-0rtt");
                const batch = yield* reader.pull;
                return batch[0];
              }),
            );
            clientWs.close();
            expect(reply).toBe("srv:phase2-client-0rtt");
          } finally {
            session.close();
            wss.close();
            hostServer.close();
            yield* Effect.promise(() => relay.close());
            NodeFS.rmSync(tmpDir, { recursive: true, force: true });
          }
        }),
    );
  });
});
