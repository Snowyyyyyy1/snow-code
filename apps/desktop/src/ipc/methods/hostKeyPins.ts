import { type DesktopHostKeyPinMismatch, HostKeyPin } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as HostKeyPins from "../../hostKeys/HostKeyPins.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { HOST_KEY_PIN_MISMATCH_CHANNEL, TRUST_HOST_KEY_PIN_CHANNEL } from "../channels.ts";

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
  const sessions = new Set<Electron.Session>();
  const runFork = Effect.runForkWith(yield* Effect.context());

  // Chromium remembers the refusal, so this runs once per refused key and hostname, not per retry.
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
  };
  pinSession(Electron.session.defaultSession);
  yield* app.on("session-created", pinSession);

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: TRUST_HOST_KEY_PIN_CHANNEL,
      payload: TrustHostKeyPinInput,
      result: Schema.Void,
      handler: ({ origin, hostKeyPin }) =>
        pins.trust(origin, hostKeyPin)
          ? // An open connection already passed the old pin's check.
            Effect.forEach(
              sessions,
              (session) => Effect.promise(() => session.closeAllConnections()),
              { discard: true },
            )
          : Effect.void,
    }),
  );
});
