import { E2eeWsChannel, parseWsInitFrame, verifyWsInitFrame } from "@t3tools/shared/e2ee/frames";
import { deriveWsSessionKeys } from "@t3tools/shared/e2ee/handshake";
import {
  E2eeError,
  type ReplayWindow,
  bytesToUtf8,
  toBase64Url,
  utf8ToBytes,
} from "@t3tools/shared/e2ee/protocol";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

export interface E2eeSocketServerDeps {
  readonly environmentId: string;
  readonly getDeviceKey: (deviceKeyIdB64u: string) => Effect.Effect<Option.Option<Uint8Array>>;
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
  let activeChannel: E2eeWsChannel | undefined;

  const initChannel = Effect.fn("E2eeWsWrapper.initChannel")(
    function* (frame: Uint8Array) {
      const parsed = yield* Effect.try({
        try: () => parseWsInitFrame(frame),
        catch: toReadSocketError,
      });
      const deviceKeyIdB64u = toBase64Url(parsed.deviceKeyId);
      const deviceKeyOpt = yield* deps.getDeviceKey(deviceKeyIdB64u);
      if (Option.isNone(deviceKeyOpt)) {
        return yield* toReadSocketError(
          new E2eeError("unknown_device", "Unknown E2EE device key."),
        );
      }
      const deviceKey = deviceKeyOpt.value;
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
      yield* Deferred.succeed(channelDeferred, channel);
      return channel;
    },
    Effect.tapError((error) => Deferred.fail(channelDeferred, error).pipe(Effect.ignore)),
  );

  return Socket.make({
    reader: Effect.map(socket.reader, (reader) => {
      const pull: Effect.Effect<
        readonly [string | Uint8Array, ...(string | Uint8Array)[]],
        Socket.SocketError
      > = Effect.gen(function* () {
        while (true) {
          const batch = yield* reader.pull;
          const decrypted: Array<string> = [];
          for (const item of batch) {
            if (typeof item === "string") {
              const err = toReadSocketError(
                new E2eeError(
                  "invalid_format",
                  "Plaintext WebSocket text frame rejected on E2EE socket.",
                ),
              );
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
            decrypted.push(bytesToUtf8(opened.plaintext));
          }
          if (decrypted.length > 0) {
            return decrypted as [string, ...string[]];
          }
        }
      });
      return {
        upgrade: reader.upgrade,
        pull,
      };
    }),
    writer: Effect.map(socket.writer, (writer) => {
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
