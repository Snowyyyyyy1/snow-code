import {
  type DesktopHostKeyPinMismatch,
  DesktopHostKeyPinTrustResult,
  HostKeyPin,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { guardHostKeyRequests } from "../../hostKeys/hostKeyRequests.ts";
import * as HostKeyPins from "../../hostKeys/HostKeyPins.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  HOST_KEY_PIN_MISMATCH_CHANNEL,
  RECHECK_HOST_KEY_PINS_CHANNEL,
  TRUST_HOST_KEY_PIN_CHANNEL,
} from "../channels.ts";

const isHttpsOrigin = (value: string) => {
  const url = URL.parse(value);
  return url !== null && url.protocol === "https:" && url.origin === value;
};

const TrustHostKeyPinInput = Schema.Struct({
  origin: Schema.String.check(Schema.makeFilter(isHttpsOrigin)),
  hostKeyPin: HostKeyPin,
});

type VerifyProc = Parameters<Electron.Session["setCertificateVerifyProc"]>[0] & {};

/** Answers Chromium for every certificate a session verifies; only pinned hostnames are decided here. */
const makeVerifyProc =
  (
    pins: HostKeyPins.HostKeyPins["Service"],
    onMismatch: (mismatch: DesktopHostKeyPinMismatch) => void,
  ): VerifyProc =>
  (request, callback) => {
    const verdict = pins.verify(request.hostname, request.certificate.data);
    for (const mismatch of verdict.mismatches) onMismatch(mismatch);
    callback(verdict.result);
  };

/**
 * Pins hosts in every Electron session, including preview partitions, and lets the app window hand
 * pins over. Other windows cannot: DesktopIpc refuses senders other than the app window, and a pin
 * makes Chromium skip its own checks for that hostname.
 */
export const installHostKeyPins = Effect.fn("desktop.ipc.installHostKeyPins")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const app = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const pins = yield* HostKeyPins.HostKeyPins;
  const runFork = Effect.runForkWith(yield* Effect.context());
  const sessions = new Set<Electron.Session>();

  const verifyProc = makeVerifyProc(pins, (mismatch) =>
    runFork(
      Effect.logWarning("A pinned host presented another TLS key; refused.", mismatch).pipe(
        Effect.andThen(electronWindow.sendAll(HOST_KEY_PIN_MISMATCH_CHANNEL, mismatch)),
      ),
    ),
  );
  const pinSession = (session: Electron.Session) => {
    sessions.add(session);
    session.setCertificateVerifyProc(verifyProc);
    guardHostKeyRequests(session, pins);
  };
  pinSession(Electron.session.defaultSession);
  yield* app.on("session-created", pinSession);

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: TRUST_HOST_KEY_PIN_CHANNEL,
      payload: TrustHostKeyPinInput,
      result: DesktopHostKeyPinTrustResult,
      handler: Effect.fnUntraced(function* ({ origin, hostKeyPin }) {
        const alreadyRevoked = pins.lookup(origin).state === "revoked";
        const result = pins.trust(origin, hostKeyPin);
        if (result === "mismatch") {
          yield* Effect.logWarning(
            "Refusing a pinned host whose key did not match earlier, until the network changes or the user retries.",
            { origin },
          );
        }
        if (result === "restart-required" && !alreadyRevoked) {
          yield* Effect.forEach(
            sessions,
            (session) => Effect.promise(() => session.closeAllConnections()),
            { discard: true, concurrency: "unbounded" },
          );
        }
        return result;
      }),
    }),
  );

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: RECHECK_HOST_KEY_PINS_CHANNEL,
      payload: Schema.Void,
      result: Schema.Void,
      handler: Effect.fnUntraced(function* () {
        const forgotten = pins.forgetRefusals();
        if (forgotten > 0) {
          yield* Effect.logInfo("A retry lets refused pinned hosts check their key again.", {
            hosts: forgotten,
          });
        }
      }),
    }),
  );
});
