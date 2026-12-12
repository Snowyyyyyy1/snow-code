/**
 * [INPUT]: depends on device keys, the replay window and the frame codec from @t3tools/shared/e2ee.
 * [OUTPUT]: provides withE2eeSocket: it verifies the init frame, then encrypts and decrypts both directions.
 * [POS]: the server end of encrypted WebSocket channels. RPC reads text frames; the preview tunnel reads raw bytes.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { E2eeWsChannel, parseWsInitFrame, verifyWsInitFrame } from "@t3tools/shared/e2ee/frames";
import { deriveWsSessionKeys } from "@t3tools/shared/e2ee/handshake";
import {
  E2eeError,
  type ReplayWindow,
  bytesToUtf8,
  toBase64Url,
  utf8ToBytes,
} from "@t3tools/shared/e2ee/protocol";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

import { E2EE_WS_REVOKED_CLOSE_CODE, type E2eeDeviceKeyRecord } from "./E2eeKeyStore.ts";

export interface E2eeSocketServerDeps {
  readonly environmentId: string;
  readonly getDeviceKey: (deviceKeyIdB64u: string) => Effect.Effect<Option.Option<Uint8Array>>;
  readonly getDeviceKeyRecord?: (
    deviceKeyIdB64u: string,
  ) => Effect.Effect<Option.Option<E2eeDeviceKeyRecord>>;
  readonly expectedSessionId?: string;
  readonly binary?: boolean;
  readonly registerActiveSocket?: (deviceKeyIdB64u: string, close: () => void) => () => void;
  readonly replayWindow: ReplayWindow;
}

const toReadSocketError = (cause: unknown): Socket.SocketError =>
  new Socket.SocketError({ reason: new Socket.SocketReadError({ cause }) });

const toWriteSocketError = (cause: unknown): Socket.SocketError =>
  new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) });

/**
 * Wraps a server-side Effect `Socket.Socket` in application-layer E2EE:
 * the first incoming binary frame must be a valid 0-RTT Init frame; all subsequent
 * incoming and outgoing frames are authenticated AES-256-GCM binary frames.
 */
export function withE2eeSocket(socket: Socket.Socket, deps: E2eeSocketServerDeps): Socket.Socket {
  const channelDeferred = Deferred.makeUnsafe<E2eeWsChannel, Socket.SocketError>();
  const revokedDeferred = Deferred.makeUnsafe<never, Socket.SocketError>();
  let activeChannel: E2eeWsChannel | undefined;
  let unregisterActive: (() => void) | undefined;
  let rawWriter: Effect.Success<typeof socket.writer> | undefined;

  const unregister = () => {
    unregisterActive?.();
    unregisterActive = undefined;
  };

  const closeWithRevokedCode = (reason: string) => {
    if (rawWriter === undefined) return;
    void Effect.runPromise(
      rawWriter
        .write(new Socket.CloseEvent(E2EE_WS_REVOKED_CLOSE_CODE, reason))
        .pipe(Effect.ignore),
    );
  };

  const kickOnRevoke = () => {
    unregister();
    const error = new Socket.SocketError({
      reason: new Socket.SocketCloseError({
        code: E2EE_WS_REVOKED_CLOSE_CODE,
        closeReason: "e2ee_device_revoked",
      }),
    });
    Deferred.doneUnsafe(revokedDeferred, Exit.fail(error));
    Deferred.doneUnsafe(channelDeferred, Exit.fail(error));
    closeWithRevokedCode("e2ee_device_revoked");
  };

  const lookupDeviceKeyRecord = (deviceKeyIdB64u: string) =>
    deps.getDeviceKeyRecord !== undefined
      ? deps.getDeviceKeyRecord(deviceKeyIdB64u)
      : deps
          .getDeviceKey(deviceKeyIdB64u)
          .pipe(
            Effect.map(
              Option.map((deviceKey): E2eeDeviceKeyRecord => ({ deviceKey, sessionId: null })),
            ),
          );

  const initChannel = Effect.fn("E2eeWsWrapper.initChannel")(
    function* (frame: Uint8Array) {
      const parsed = yield* Effect.try({
        try: () => parseWsInitFrame(frame),
        catch: toReadSocketError,
      });
      const deviceKeyIdB64u = toBase64Url(parsed.deviceKeyId);
      const recordOpt = yield* lookupDeviceKeyRecord(deviceKeyIdB64u);
      if (Option.isNone(recordOpt)) {
        closeWithRevokedCode("unknown_device");
        return yield* toReadSocketError(
          new E2eeError("unknown_device", "Unknown E2EE device key."),
        );
      }
      const { deviceKey, sessionId: boundSessionId } = recordOpt.value;
      if (
        deps.expectedSessionId !== undefined &&
        boundSessionId !== null &&
        boundSessionId !== deps.expectedSessionId
      ) {
        return yield* toReadSocketError(
          new E2eeError("auth_failed", "E2EE device key does not match this session."),
        );
      }
      yield* Effect.try({
        try: () => {
          verifyWsInitFrame({ parsed, deviceKey });
          deps.replayWindow.checkAndRecord(
            `ws:${deviceKeyIdB64u}:${toBase64Url(parsed.connNonce)}`,
            parsed.unixSec,
          );
        },
        catch: toReadSocketError,
      });
      const keys = yield* Effect.try({
        try: () =>
          deriveWsSessionKeys({
            deviceKey,
            deviceKeyId: parsed.deviceKeyId,
            environmentId: deps.environmentId,
            connNonce: parsed.connNonce,
          }),
        catch: toReadSocketError,
      });
      const channel = new E2eeWsChannel({ role: "server", ...keys });
      activeChannel = channel;
      if (deps.registerActiveSocket !== undefined) {
        unregister();
        unregisterActive = deps.registerActiveSocket(deviceKeyIdB64u, kickOnRevoke);
      }
      yield* Deferred.succeed(channelDeferred, channel);
      return channel;
    },
    Effect.tapError((error) => Deferred.fail(channelDeferred, error).pipe(Effect.ignore)),
  );

  return Socket.make({
    reader: Effect.gen(function* () {
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      rawWriter = writer;
      yield* Effect.addFinalizer(() => Effect.sync(unregister));
      const pull: Effect.Effect<
        readonly [string | Uint8Array, ...(string | Uint8Array)[]],
        Socket.SocketError
      > = Effect.gen(function* () {
        while (true) {
          const batch = yield* Effect.raceFirst(reader.pull, Deferred.await(revokedDeferred)).pipe(
            Effect.tapError(() => Effect.sync(unregister)),
          );
          const decrypted: Array<string | Uint8Array> = [];
          for (const item of batch) {
            if (typeof item === "string") {
              const err = toReadSocketError(
                new E2eeError(
                  "invalid_format",
                  "Plaintext WebSocket text frame rejected on E2EE socket.",
                ),
              );
              unregister();
              yield* Deferred.fail(channelDeferred, err).pipe(Effect.ignore);
              return yield* err;
            }
            if (activeChannel === undefined) {
              yield* initChannel(item);
              continue;
            }
            const channel = activeChannel;
            const opened = yield* Effect.tryPromise({
              try: () => channel.open(item),
              catch: toReadSocketError,
            });
            decrypted.push(deps.binary ? opened.plaintext : bytesToUtf8(opened.plaintext));
          }
          if (Arr.isArrayNonEmpty(decrypted)) return decrypted;
        }
      });
      return {
        upgrade: reader.upgrade,
        pull,
      };
    }),
    writer: Effect.map(socket.writer, (writer) => {
      rawWriter = writer;
      const writeLock = Semaphore.makeUnsafe(1);
      const sealBytes = Effect.fnUntraced(function* (
        channel: E2eeWsChannel,
        chunk: string | Uint8Array,
      ) {
        const plaintext = typeof chunk === "string" ? utf8ToBytes(chunk) : chunk;
        return yield* Effect.tryPromise({
          try: () => channel.seal(plaintext),
          catch: toWriteSocketError,
        });
      });
      const write = Effect.fnUntraced(function* (chunk: string | Uint8Array | Socket.CloseEvent) {
        if (chunk instanceof Socket.CloseEvent) {
          unregister();
          return yield* writer.write(chunk);
        }
        const channel = yield* Deferred.await(channelDeferred);
        return yield* writeLock.withPermits(1)(
          Effect.gen(function* () {
            return yield* writer.write(yield* sealBytes(channel, chunk));
          }),
        );
      });
      const writeAll = Effect.fnUntraced(function* (chunks: ReadonlyArray<string | Uint8Array>) {
        if (chunks.length === 0) return;
        const channel = yield* Deferred.await(channelDeferred);
        return yield* writeLock.withPermits(1)(
          Effect.gen(function* () {
            const sealed: Array<Uint8Array> = [];
            for (const chunk of chunks) {
              sealed.push(yield* sealBytes(channel, chunk));
            }
            if (sealed.length > 0) {
              yield* writer.writeAll(sealed as [Uint8Array, ...Uint8Array[]]);
            }
          }),
        );
      });
      return { write, writeAll };
    }),
  });
}
