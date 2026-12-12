// oxlint-disable effecttsgo/node-builtin-import -- Electron supplies PEM certificates; Effect has no X.509 parser.
import * as NodeCrypto from "node:crypto";
import {
  type DesktopHostKeyPinMismatch,
  DesktopHostKeyPinTrustResult,
  HostKeyPin,
} from "@t3tools/contracts";
import { hostKeyPinFromSpkiDer } from "@t3tools/shared/hostKeyPin";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  HOST_KEY_PIN_MISMATCH_CHANNEL,
  RECHECK_HOST_KEY_PINS_CHANNEL,
  TRUST_HOST_KEY_PIN_CHANNEL,
} from "../channels.ts";

type PinnedHost = {
  pin: HostKeyPin;
  origins: Set<string>;
  refused: boolean;
  revoked: boolean;
};

const hostnameOf = (origin: string) =>
  new URL(origin).hostname.replace(/^\[|\]$|\.$/g, "").toLowerCase();

export function makeHostKeyPins() {
  const hosts = new Map<string, PinnedHost>();
  const verifiedHosts = new Set<string>();
  return {
    trust(origin: string, pin: HostKeyPin): DesktopHostKeyPinTrustResult {
      const hostname = hostnameOf(origin);
      const host = hosts.get(hostname);
      if (host === undefined) {
        const revoked = verifiedHosts.has(hostname);
        hosts.set(hostname, { pin, origins: new Set([origin]), refused: false, revoked });
        return revoked ? "restart-required" : "trusted";
      }
      if (host.revoked) return "restart-required";
      if (host.pin === pin) {
        host.origins.add(origin);
        return host.refused ? "mismatch" : "trusted";
      }
      if (!host.origins.has(origin) || host.origins.size > 1) return "hostname-conflict";
      host.revoked = true;
      return "restart-required";
    },
    permits(url: string) {
      const parsed = new URL(url);
      const host = hosts.get(hostnameOf(url));
      return (
        host === undefined ||
        (!host.revoked && (parsed.protocol === "https:" || parsed.protocol === "wss:"))
      );
    },
    verify(hostname: string, certificatePem: string) {
      const name = hostnameOf(`https://${hostname.includes(":") ? `[${hostname}]` : hostname}`);
      verifiedHosts.add(name);
      const host = hosts.get(name);
      const mismatches: DesktopHostKeyPinMismatch[] = [];
      if (host === undefined) return { result: -3, mismatches };
      if (host.revoked) return { result: -2, mismatches };
      let presentedKeyPin: HostKeyPin | null = null;
      try {
        const certificate = new NodeCrypto.X509Certificate(certificatePem);
        presentedKeyPin = hostKeyPinFromSpkiDer(
          certificate.publicKey.export({ type: "spki", format: "der" }),
        );
      } catch {
        presentedKeyPin = null;
      }
      if (presentedKeyPin === host.pin) return { result: 0, mismatches };
      if (!host.refused) {
        host.refused = true;
        for (const origin of host.origins) {
          mismatches.push({ origin, hostKeyPin: host.pin, presentedKeyPin });
        }
      }
      return { result: -2, mismatches };
    },
    recheck() {
      for (const host of hosts.values()) host.refused = false;
    },
  };
}

const isHttpsOrigin = (value: string) => {
  const url = URL.parse(value);
  return url !== null && url.protocol === "https:" && url.origin === value;
};

export const installHostKeyPins = Effect.fn("desktop.ipc.installHostKeyPins")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const app = yield* ElectronApp.ElectronApp;
  const windows = yield* ElectronWindow.ElectronWindow;
  const runFork = Effect.runForkWith(yield* Effect.context());
  const pins = makeHostKeyPins();
  const sessions = new Set<Electron.Session>();
  const install = (session: Electron.Session) => {
    sessions.add(session);
    session.setCertificateVerifyProc((request, callback) => {
      const verdict = pins.verify(request.hostname, request.certificate.data);
      for (const mismatch of verdict.mismatches) {
        runFork(windows.sendAll(HOST_KEY_PIN_MISMATCH_CHANNEL, mismatch));
      }
      callback(verdict.result);
    });
    session.webRequest.onBeforeRequest(
      { urls: ["*://*/*", "ws://*/*", "wss://*/*"] },
      (request, respond) => respond({ cancel: !pins.permits(request.url) }),
    );
  };
  install(Electron.session.defaultSession);
  yield* app.on("session-created", install);
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: TRUST_HOST_KEY_PIN_CHANNEL,
      payload: Schema.Struct({
        origin: Schema.String.check(Schema.makeFilter(isHttpsOrigin)),
        hostKeyPin: HostKeyPin,
      }),
      result: DesktopHostKeyPinTrustResult,
      handler: Effect.fnUntraced(function* ({ origin, hostKeyPin }) {
        const result = pins.trust(origin, hostKeyPin);
        if (result === "restart-required") {
          yield* Effect.forEach(
            sessions,
            (session) => Effect.promise(() => session.closeAllConnections()),
            {
              discard: true,
              concurrency: "unbounded",
            },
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
      handler: () => Effect.sync(() => pins.recheck()),
    }),
  );
});
