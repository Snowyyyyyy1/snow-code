import { webCryptoAead, type E2eeAead } from "@t3tools/shared/e2ee/crypto";
import { E2eeWsChannel, parseWsInitFrame, verifyWsInitFrame } from "@t3tools/shared/e2ee/frames";
import {
  deriveHttpRequestKeys,
  deriveWsSessionKeys,
  generatePairingSecret,
  respondServerHandshake,
  type E2eeHandshakeRequest,
} from "@t3tools/shared/e2ee/handshake";
import {
  decryptHttpMessage,
  encryptHttpMessage,
  parseE2eeHttpHeader,
  verifyE2eeHttpHeader,
  type E2eeHttpRequestHeader,
  type E2eeHttpResponseHeader,
} from "@t3tools/shared/e2ee/httpTunnel";
import {
  E2EE_HANDSHAKE_PATH,
  E2EE_HTTP_CONTENT_TYPE,
  E2EE_HTTP_HEADER,
  E2EE_HTTP_TUNNEL_PATH,
  E2eeDirection,
  E2eeError,
  bytesToUtf8,
  toBase64Url,
  utf8ToBytes,
} from "@t3tools/shared/e2ee/protocol";
import { joinSocketFrameParts, splitSocketFrame } from "@t3tools/shared/socketFrameParts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Socket from "effect/socket/Socket";
import { describe, expect } from "vite-plus/test";

import { mapRemoteEnvironmentError } from "../connection/errors.ts";
import { RemoteEnvironmentAuthFetchError } from "../rpc/http.ts";
import { createE2eeFetch } from "./e2eeFetch.ts";
import { performClientE2eeHandshake } from "./e2eeHandshake.ts";
import {
  E2EE_WS_REVOKED_CLOSE_CODE,
  E2eeClientKeyStore,
  layerMemoryE2eeKeyStore,
} from "./e2eeKeyStore.ts";
import { withClientE2eeSocket } from "./e2eeSocket.ts";

describe("client-runtime E2EE layer", () => {
  it.layer(layerMemoryE2eeKeyStore())((it) => {
    it.effect(
      "performs 1-RTT handshake, persists K_dev, tunnels 200 KiB HTTP over /_e2ee/v1/http, and keeps legacy hosts dual-stack",
      () =>
        Effect.gen(function* () {
          const store = yield* E2eeClientKeyStore;
          const environmentId = "env-client-e2ee";
          const pairingSecret = generatePairingSecret();
          const serverKeys = new Map<string, Uint8Array>();
          const observedPaths: Array<string> = [];

          const mockServerFetch: typeof globalThis.fetch = async (input, init) => {
            const url = new URL(
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url,
            );
            observedPaths.push(url.pathname);

            if (url.origin === "https://legacy.example.com") {
              return new Response(JSON.stringify({ legacy: true }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }

            if (url.pathname === E2EE_HANDSHAKE_PATH) {
              const reqJson = JSON.parse(String(init?.body ?? "{}")) as E2eeHandshakeRequest;
              const { response, derived } = respondServerHandshake({
                request: reqJson,
                pairingSecret,
                environmentId,
              });
              serverKeys.set(derived.deviceKeyIdB64u, derived.deviceKey);
              return new Response(JSON.stringify(response), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }

            if (url.pathname === E2EE_HTTP_TUNNEL_PATH) {
              const headerVal = new Headers(init?.headers).get(E2EE_HTTP_HEADER) ?? "";
              const parsed = parseE2eeHttpHeader(headerVal);
              const deviceKey = serverKeys.get(parsed.deviceKeyIdB64u);
              if (!deviceKey) {
                return new Response(JSON.stringify({ code: "unknown_device" }), { status: 401 });
              }
              verifyE2eeHttpHeader({ parsed, deviceKey });
              const { requestKey, responseKey } = deriveHttpRequestKeys({
                deviceKey,
                deviceKeyId: parsed.deviceKeyId,
                environmentId,
                reqNonce: parsed.reqNonce,
              });
              const bodyBytes =
                init?.body instanceof Uint8Array
                  ? init.body
                  : new Uint8Array(await new Response(init?.body).arrayBuffer());
              const decodedReq = await decryptHttpMessage<E2eeHttpRequestHeader>({
                key: requestKey,
                reqNonce: parsed.reqNonce,
                direction: E2eeDirection.ClientToServer,
                ciphertext: bodyBytes,
              });

              const innerContentType = String(decodedReq.header.headers["content-type"] ?? "");
              // A standard multipart parser must read the form back as it was sent.
              const innerForm = innerContentType.startsWith("multipart/form-data")
                ? await new Response(new Uint8Array(decodedReq.body), {
                    headers: { "content-type": innerContentType },
                  }).formData()
                : null;
              const formEcho = innerForm
                ? await Promise.all(
                    [...innerForm].map(async ([name, value]) =>
                      typeof value === "string"
                        ? `${name}=${value}`
                        : `${name}=${value.name}:${await value.text()}`,
                    ),
                  )
                : [];
              const resCipher = await encryptHttpMessage({
                key: responseKey,
                reqNonce: parsed.reqNonce,
                direction: E2eeDirection.ServerToClient,
                header: {
                  status: 201,
                  headers: {
                    "content-type": "application/octet-stream",
                    "x-inner-path": decodedReq.header.path,
                    "x-inner-content-type": innerContentType,
                    "x-inner-form": encodeURIComponent(formEcho.join("&")),
                  },
                } satisfies E2eeHttpResponseHeader,
                body: decodedReq.body,
              });
              // Slices smaller than an encrypted chunk, as a network delivers them.
              const body = new ReadableStream<Uint8Array>({
                start(controller) {
                  for (let i = 0; i < resCipher.byteLength; i += 1000) {
                    controller.enqueue(resCipher.slice(i, i + 1000));
                  }
                  controller.close();
                },
              });
              return new Response(body, {
                status: 200,
                headers: { "content-type": E2EE_HTTP_CONTENT_TYPE },
              });
            }

            return new Response("not found", { status: 404 });
          };

          // 1. Handshake & persistence
          const derivedKey = yield* Effect.promise(() =>
            performClientE2eeHandshake({
              httpBaseUrl: "https://mini.r2.example.com/",
              pairingToken: "pair-tok-client",
              pairingSecret: toBase64Url(pairingSecret),
              environmentId,
              fetchFn: mockServerFetch,
            }),
          );
          yield* store.save(derivedKey);
          yield* store.bindOrigin("https://mini.r2.example.com/", environmentId);

          const loaded = yield* store.get(environmentId);
          expect(Option.isSome(loaded)).toBe(true);
          expect(Option.getOrThrow(loaded).deviceKey).toEqual(derivedKey.deviceKey);
          expect(Option.getOrThrow(loaded).suite).toBe("v2-pq");

          // 2. Wrapped fetch tunnels 200 KiB body via /_e2ee/v1/http
          const e2eeFetch = createE2eeFetch(mockServerFetch, {
            resolveKey: store.resolveByOrigin,
            aead: store.aead,
          });
          const payload = new Uint8Array(200 * 1024 + 321);
          for (let i = 0; i < payload.byteLength; i += 1) {
            payload[i] = (i * 13 + 5) & 0xff;
          }

          observedPaths.length = 0;
          const res = yield* Effect.promise(() =>
            e2eeFetch("https://mini.r2.example.com/api/attachments/upload?name=plan.bin", {
              method: "POST",
              headers: { "content-type": "application/octet-stream" },
              body: payload,
            }),
          );
          expect(res.status).toBe(201);
          expect(res.headers.get("x-inner-path")).toBe("/api/attachments/upload?name=plan.bin");
          const echoed = new Uint8Array(yield* Effect.promise(() => res.arrayBuffer()));
          expect(echoed).toEqual(payload);
          expect(observedPaths).toEqual([E2EE_HTTP_TUNNEL_PATH]);

          const form = new FormData();
          form.append("note", '你好 "quoted"');
          form.append("file", new Blob(["hello"]), "hello.txt");
          const formRes = yield* Effect.promise(() =>
            e2eeFetch("https://mini.r2.example.com/api/preview-stream/upload", {
              method: "POST",
              body: form,
            }),
          );
          expect(formRes.headers.get("x-inner-content-type")).toMatch(
            /^multipart\/form-data; boundary=/,
          );
          expect(decodeURIComponent(formRes.headers.get("x-inner-form") ?? "")).toBe(
            'note=你好 "quoted"&file=hello.txt:hello',
          );
          yield* Effect.promise(() => formRes.arrayBuffer());

          // 3. Unbound legacy host bypasses E2EE transparently
          observedPaths.length = 0;
          const legacyRes = yield* Effect.promise(() =>
            e2eeFetch("https://legacy.example.com/api/projects"),
          );
          expect(legacyRes.status).toBe(200);
          expect(observedPaths).toEqual(["/api/projects"]);

          // 4. MITM server response rejected
          const mitmFetch: typeof globalThis.fetch = async (input, init) => {
            const resp = await mockServerFetch(input, init);
            const json = (await resp.json()) as Record<string, string>;
            json["serverEphemeralPub"] = toBase64Url(new Uint8Array(32).fill(7));
            return new Response(JSON.stringify(json), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          };
          const mitmError = yield* Effect.tryPromise({
            try: () =>
              performClientE2eeHandshake({
                httpBaseUrl: "https://mini.r2.example.com/",
                pairingToken: "pair-tok-mitm",
                pairingSecret,
                environmentId,
                fetchFn: mitmFetch,
              }),
            catch: (cause) =>
              cause instanceof E2eeError ? cause : new E2eeError("auth_failed", String(cause)),
          }).pipe(Effect.flip);
          expect(mitmError).toBeInstanceOf(E2eeError);
        }),
    );

    it.effect(
      "wraps client WS inside joinSocketFrameParts with 0-RTT Init and bidirectional encryption",
      () =>
        Effect.gen(function* () {
          const environmentId = "env-ws-client";
          const deviceKey = new Uint8Array(32).fill(9);
          const deviceKeyId = new Uint8Array(16).fill(4);
          const key = {
            environmentId,
            deviceKey,
            deviceKeyId,
            deviceKeyIdB64u: toBase64Url(deviceKeyId),
          };

          const sentToWire: Array<string | Uint8Array> = [];
          const incomingFromWire: Array<Uint8Array> = [];
          let serverChannel: E2eeWsChannel | undefined;

          const mockWireSocket = Socket.make({
            reader: Effect.succeed({
              upgrade: () => Effect.void,
              pull: Effect.sync(() => {
                const items = incomingFromWire.splice(0, incomingFromWire.length);
                return items as [Uint8Array, ...Uint8Array[]];
              }),
            }),
            writer: Effect.succeed({
              write: (chunk) =>
                Effect.sync(() => {
                  if (!(chunk instanceof Socket.CloseEvent)) sentToWire.push(chunk);
                }),
              writeAll: (chunks) =>
                Effect.sync(() => {
                  for (const chunk of chunks) sentToWire.push(chunk);
                }),
            }),
          });

          const socket = joinSocketFrameParts(withClientE2eeSocket(mockWireSocket, { key }));
          const writer = yield* socket.writer;
          const reader = yield* socket.reader;

          // First outbound frame must send 65B Init + encrypted frame in 0-RTT.
          yield* writer.write('{"_tag":"Ping"}');
          expect(sentToWire.length).toBe(2);
          const initFrame = sentToWire[0] as Uint8Array;
          const dataFrame = sentToWire[1] as Uint8Array;
          const parsedInit = parseWsInitFrame(initFrame);
          verifyWsInitFrame({ parsed: parsedInit, deviceKey });
          const keys = deriveWsSessionKeys({
            deviceKey,
            deviceKeyId,
            environmentId,
            connNonce: parsedInit.connNonce,
          });
          serverChannel = new E2eeWsChannel({ role: "server", ...keys });
          const opened = yield* Effect.promise(() => serverChannel!.open(dataFrame));
          expect(bytesToUtf8(opened.plaintext)).toBe('{"_tag":"Ping"}');

          // Server sends a split multi-part frame encrypted back to client -> joinSocketFrameParts reassembles it!
          const largeServerJson = JSON.stringify({ data: "x".repeat(60_000) });
          const parts = splitSocketFrame(largeServerJson);
          expect(parts.length).toBeGreaterThan(1);
          for (const part of parts) {
            const sealed = yield* Effect.promise(() => serverChannel!.seal(utf8ToBytes(part)));
            incomingFromWire.push(sealed);
          }
          const pulled = yield* reader.pull;
          expect(pulled[pulled.length - 1]).toBe(largeServerJson);
        }),
    );

    it.effect(
      "serializes concurrent large and small client WS writes without seq reordering or duplicate Init",
      () =>
        Effect.gen(function* () {
          const environmentId = "env-ws-concurrent";
          const deviceKey = new Uint8Array(32).fill(11);
          const deviceKeyId = new Uint8Array(16).fill(5);
          const key = {
            environmentId,
            deviceKey,
            deviceKeyId,
            deviceKeyIdB64u: toBase64Url(deviceKeyId),
          };

          // Deterministic microtask delay proportional to plaintext size so large frames finish after small ones without a lock.
          const delayedAead: E2eeAead = {
            seal: async (k, nonce, plaintext, aad) => {
              const yieldTurns = plaintext.byteLength > 1_000 ? 8 : 1;
              for (let turn = 0; turn < yieldTurns; turn += 1) {
                await Promise.resolve();
              }
              return webCryptoAead.seal(k, nonce, plaintext, aad);
            },
            open: (k, nonce, ciphertext, aad) => webCryptoAead.open(k, nonce, ciphertext, aad),
          };

          const sentToWire: Array<Uint8Array> = [];
          const mockWireSocket = Socket.make({
            reader: Effect.succeed({
              upgrade: () => Effect.void,
              pull: Effect.never,
            }),
            writer: Effect.succeed({
              write: (chunk) =>
                Effect.sync(() => {
                  if (chunk instanceof Uint8Array) sentToWire.push(chunk);
                }),
              writeAll: (chunks) =>
                Effect.sync(() => {
                  for (const chunk of chunks) {
                    if (chunk instanceof Uint8Array) sentToWire.push(chunk);
                  }
                }),
            }),
          });

          const socket = withClientE2eeSocket(mockWireSocket, { key, aead: delayedAead });
          const writer = yield* socket.writer;

          const payloads = Array.from({ length: 16 }, (_, i) =>
            i % 2 === 0 ? `large-${i}:${"L".repeat(8_000)}` : `small-${i}`,
          );
          yield* Effect.forEach(payloads, (msg) => writer.write(msg), { concurrency: "unbounded" });

          // Exactly 1 Init frame followed by 16 encrypted frames in strict seq order 0..15.
          expect(sentToWire.length).toBe(payloads.length + 1);
          const parsedInit = parseWsInitFrame(sentToWire[0]!);
          verifyWsInitFrame({ parsed: parsedInit, deviceKey });
          const keys = deriveWsSessionKeys({
            deviceKey,
            deviceKeyId,
            environmentId,
            connNonce: parsedInit.connNonce,
          });
          const serverChannel = new E2eeWsChannel({ role: "server", ...keys });
          const decrypted: Array<string> = [];
          for (let i = 1; i < sentToWire.length; i += 1) {
            const opened = yield* Effect.promise(() => serverChannel.open(sentToWire[i]!));
            expect(opened.seq).toBe(BigInt(i - 1));
            decrypted.push(bytesToUtf8(opened.plaintext));
          }
          expect(decrypted.toSorted()).toEqual(payloads.toSorted());
        }),
    );

    it.effect(
      "fails closed in createE2eeFetch when an origin is bound to E2EE but K_dev is missing",
      () =>
        Effect.gen(function* () {
          let baseFetchCalled = false;
          const baseFetch: typeof globalThis.fetch = async () => {
            baseFetchCalled = true;
            return new Response("plaintext");
          };
          const wrapped = createE2eeFetch(baseFetch, {
            resolveKey: async () => null,
            isOriginBound: (origin) => origin === "https://bound-missing.example.test",
          });

          const err = yield* Effect.tryPromise({
            try: () => wrapped("https://bound-missing.example.test/api/assets/test.png"),
            catch: (cause) =>
              cause instanceof E2eeError ? cause : new E2eeError("auth_failed", String(cause)),
          }).pipe(Effect.flip);

          expect(err).toBeInstanceOf(E2eeError);
          expect(err.code).toBe("unknown_device");
          expect(baseFetchCalled).toBe(false);
        }),
    );

    it.effect(
      "evicts local device key and maps to ConnectionBlockedError on outer HTTP 401 unknown_device",
      () =>
        Effect.gen(function* () {
          const store = yield* E2eeClientKeyStore;
          const origin = "https://revoked-http.example.test";
          const environmentId = "env-revoked-http";
          const key = {
            environmentId,
            deviceKey: new Uint8Array(32).fill(7),
            deviceKeyId: new Uint8Array(16).fill(8),
            deviceKeyIdB64u: toBase64Url(new Uint8Array(16).fill(8)),
          };
          yield* store.save(key);
          yield* store.bindOrigin(origin, environmentId);

          let callbackOrigin: string | undefined;
          const wrapped = createE2eeFetch(
            async () =>
              new Response(JSON.stringify({ code: "unknown_device", message: "Revoked" }), {
                status: 401,
                headers: { "content-type": "application/json" },
              }),
            {
              resolveKey: store.resolveByOrigin,
              isOriginBound: store.isOriginBound,
              onDeviceKeyRevoked: (revokedOrigin) => {
                callbackOrigin = revokedOrigin;
              },
            },
          );

          const err = yield* Effect.promise(() =>
            wrapped(`${origin}/api/auth/session`).then(
              () => null,
              (cause: unknown) => cause,
            ),
          );

          expect(err).toBeInstanceOf(E2eeError);
          expect((err as E2eeError).code).toBe("unknown_device");
          expect(callbackOrigin).toBe(origin);
          expect(Option.isNone(yield* store.get(environmentId))).toBe(true);
          expect(store.isOriginBound(origin)).toBe(true);

          const mapped = mapRemoteEnvironmentError(
            new RemoteEnvironmentAuthFetchError({ message: "fetch failed", cause: err }),
          );
          expect(mapped._tag).toBe("ConnectionBlockedError");
          expect(mapped.reason).toBe("authentication");
        }),
    );

    it.effect("evicts local device key when client E2EE WebSocket closes with code 4410", () =>
      Effect.gen(function* () {
        const store = yield* E2eeClientKeyStore;
        const environmentId = "env-revoked-ws";
        const key = {
          environmentId,
          deviceKey: new Uint8Array(32).fill(3),
          deviceKeyId: new Uint8Array(16).fill(6),
          deviceKeyIdB64u: toBase64Url(new Uint8Array(16).fill(6)),
        };
        yield* store.save(key);
        yield* store.bindOrigin("https://revoked-ws.example.test", environmentId);

        const mockWireSocket = Socket.make({
          reader: Effect.succeed({
            upgrade: () => Effect.void,
            pull: Effect.fail(
              new Socket.SocketError({
                reason: new Socket.SocketCloseError({
                  code: E2EE_WS_REVOKED_CLOSE_CODE,
                  closeReason: "e2ee_device_revoked",
                }),
              }),
            ),
          }),
          writer: Effect.succeed({
            write: () => Effect.void,
            writeAll: () => Effect.void,
          }),
        });

        let revokedNotified = false;
        const socket = withClientE2eeSocket(mockWireSocket, {
          key,
          onDeviceKeyRevoked: () => {
            revokedNotified = true;
          },
        });
        const reader = yield* socket.reader;
        const closeErr = yield* reader.pull.pipe(Effect.flip);
        expect(closeErr.reason._tag).toBe("SocketCloseError");
        if (closeErr.reason._tag === "SocketCloseError") {
          expect(closeErr.reason.code).toBe(4410);
        }
        expect(revokedNotified).toBe(true);
        expect(Option.isNone(yield* store.get(environmentId))).toBe(true);
      }),
    );
  });
});
