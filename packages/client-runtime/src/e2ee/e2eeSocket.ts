import { randomBytes, webCryptoAead, type E2eeAead } from "@t3tools/shared/e2ee/crypto";
import { E2eeWsChannel, encodeWsInitFrame } from "@t3tools/shared/e2ee/frames";
import { deriveWsSessionKeys } from "@t3tools/shared/e2ee/handshake";
import {
  E2EE_CONN_NONCE_BYTES,
  E2eeError,
  bytesToUtf8,
  utf8ToBytes,
} from "@t3tools/shared/e2ee/protocol";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

import {
  E2EE_WS_REVOKED_CLOSE_CODE,
  revokeStoredClientKey,
  type E2eeClientKey,
} from "./e2eeKeyStore.ts";

export interface ClientE2eeSocketOptions {
  readonly key: E2eeClientKey;
  readonly aead?: E2eeAead;
  readonly connNonce?: Uint8Array;
  readonly onDeviceKeyRevoked?: () => Promise<void> | void;
}

const toReadSocketError = (cause: unknown): Socket.SocketError =>
  new Socket.SocketError({ reason: new Socket.SocketReadError({ cause }) });

const toWriteSocketError = (cause: unknown): Socket.SocketError =>
  new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) });

/**
 * Wraps a client-side Effect `Socket.Socket` in application-layer E2EE.
 * Must be placed inside `joinSocketFrameParts` so split frame parts and pings
 * are encrypted before hitting the wire. Sends the 65-byte 0-RTT Init frame
 * ahead of the first outbound encrypted frame without waiting for a server reply.
 */
export function withClientE2eeSocket(
  socket: Socket.Socket,
  options: ClientE2eeSocketOptions,
): Socket.Socket {
  const connNonce = options.connNonce ?? randomBytes(E2EE_CONN_NONCE_BYTES);
  const aead = options.aead ?? webCryptoAead;
  const sessionKeys = deriveWsSessionKeys({
    deviceKey: options.key.deviceKey,
    deviceKeyId: options.key.deviceKeyId,
    environmentId: options.key.environmentId,
    connNonce,
  });
  const channel = new E2eeWsChannel({
    role: "client",
    ...sessionKeys,
    aead,
  });
  const initFrame = encodeWsInitFrame({
    deviceKey: options.key.deviceKey,
    deviceKeyId: options.key.deviceKeyId,
    connNonce,
  });
  let initSent = false;

  return Socket.make({
    reader: Effect.map(socket.reader, (reader) => {
      const pull: Effect.Effect<
        readonly [string | Uint8Array, ...(string | Uint8Array)[]],
        Socket.SocketError
      > = Effect.gen(function* () {
        const batch = yield* reader.pull.pipe(
          Effect.tapError((error) =>
            error.reason._tag === "SocketCloseError" &&
            error.reason.code === E2EE_WS_REVOKED_CLOSE_CODE
              ? Effect.promise(async () => {
                  await revokeStoredClientKey(options.key);
                  await options.onDeviceKeyRevoked?.();
                })
              : Effect.void,
          ),
        );
        const decrypted: Array<string> = [];
        for (const item of batch) {
          if (typeof item === "string") {
            return yield* toReadSocketError(
              new E2eeError(
                "invalid_format",
                "Plaintext WebSocket text frame rejected on client E2EE socket.",
              ),
            );
          }
          const opened = yield* Effect.tryPromise({
            try: () => channel.open(item),
            catch: toReadSocketError,
          });
          decrypted.push(bytesToUtf8(opened.plaintext));
        }
        return decrypted as [string, ...string[]];
      });
      return {
        upgrade: reader.upgrade,
        pull,
      };
    }),
    writer: Effect.map(socket.writer, (writer) => {
      const writeLock = Semaphore.makeUnsafe(1);
      const sealBytes = Effect.fnUntraced(function* (chunk: string | Uint8Array) {
        const plaintext = typeof chunk === "string" ? utf8ToBytes(chunk) : chunk;
        return yield* Effect.tryPromise({
          try: () => channel.seal(plaintext),
          catch: toWriteSocketError,
        });
      });
      const write = Effect.fnUntraced(function* (chunk: string | Uint8Array | Socket.CloseEvent) {
        if (chunk instanceof Socket.CloseEvent) {
          return yield* writeLock.withPermits(1)(writer.write(chunk));
        }
        return yield* writeLock.withPermits(1)(
          Effect.gen(function* () {
            const sealed = yield* sealBytes(chunk);
            if (!initSent) {
              initSent = true;
              yield* writer.writeAll([initFrame, sealed]);
              return;
            }
            yield* writer.write(sealed);
          }),
        );
      });
      const writeAll = Effect.fnUntraced(function* (chunks: ReadonlyArray<string | Uint8Array>) {
        if (chunks.length === 0) return;
        return yield* writeLock.withPermits(1)(
          Effect.gen(function* () {
            const frames: Array<Uint8Array> = [];
            const includeInit = !initSent;
            if (includeInit) {
              frames.push(initFrame);
            }
            for (const chunk of chunks) {
              frames.push(yield* sealBytes(chunk));
            }
            if (includeInit) {
              initSent = true;
            }
            yield* writer.writeAll(frames as [Uint8Array, ...Uint8Array[]]);
          }),
        );
      });
      return { write, writeAll };
    }),
  });
}
