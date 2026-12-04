// @effect-diagnostics nodeBuiltinImport:off -- Real TLS servers and certificate fixtures, read from disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { expect, vi } from "vite-plus/test";

type Proc = (
  request: { readonly hostname: string; readonly certificate: { readonly data: string } },
  callback: (result: number) => void,
) => void;

const native = vi.hoisted(() => {
  const makeSession = () => ({
    proc: undefined as Proc | undefined,
    closed: 0,
    setCertificateVerifyProc(proc: Proc) {
      this.proc = proc;
    },
    closeAllConnections() {
      this.closed += 1;
      return Promise.resolve();
    },
  });
  return { makeSession, defaultSession: makeSession(), listeners: new Map<string, Function>() };
});
vi.mock("electron", () => ({
  session: { defaultSession: native.defaultSession },
  app: {
    on: (event: string, listener: Function) => native.listeners.set(event, listener),
    removeListener: (event: string) => native.listeners.delete(event),
  },
}));

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as HostKeyPins from "../../hostKeys/HostKeyPins.ts";
import { hostKeyPinOfCertificate } from "../../hostKeys/pinnedTls.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { installHostKeyPins } from "./hostKeyPins.ts";

const fixture = (name: string) =>
  NodeFS.readFileSync(new URL(`../../hostKeys/fixtures/${name}`, import.meta.url), "utf8");
const hostCert = fixture("pinned-host-cert.pem");
const otherCert = fixture("other-host-cert.pem");
const hostPin = hostKeyPinOfCertificate(new NodeCrypto.X509Certificate(hostCert));
const otherPin = hostKeyPinOfCertificate(new NodeCrypto.X509Certificate(otherCert));

const verify = (session: ReturnType<typeof native.makeSession>, hostname: string, data: string) =>
  new Promise<number>((resolve) => session.proc!({ hostname, certificate: { data } }, resolve));

it.effect("pins every session from the app window's trust and reports refused keys", () =>
  Effect.gen(function* () {
    const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sent = yield* Queue.unbounded<readonly [string, unknown]>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* installHostKeyPins();
        const preview = native.makeSession();
        native.listeners.get("session-created")!(preview);
        const trust = (input: unknown) =>
          Promise.resolve(
            handlers.get("desktop:trust-host-key-pin")!({ sender: { id: 1 } }, input),
          );

        for (const invalid of [
          { origin: "http://relay.example", hostKeyPin: hostPin },
          { origin: "https://relay.example/path", hostKeyPin: hostPin },
          { origin: "https://relay.example", hostKeyPin: "sha256/short" },
        ]) {
          yield* Effect.promise(() => expect(trust(invalid)).rejects.toBeDefined());
        }
        expect(yield* Effect.promise(() => verify(preview, "relay.example", hostCert))).toBe(-3);

        yield* Effect.promise(() =>
          trust({ origin: "https://relay.example", hostKeyPin: hostPin }),
        );
        for (const session of [native.defaultSession, preview]) {
          expect(yield* Effect.promise(() => verify(session, "relay.example", hostCert))).toBe(0);
          expect(yield* Effect.promise(() => verify(session, "relay.example", otherCert))).toBe(-2);
          expect(yield* Effect.promise(() => verify(session, "other.example", otherCert))).toBe(-3);
        }
        const mismatch = [
          "desktop:host-key-pin-mismatch",
          { origin: "https://relay.example", hostKeyPin: hostPin, presentedKeyPin: otherPin },
        ];
        // One per refusal: the default session's and the preview's.
        expect([yield* Queue.take(sent), yield* Queue.take(sent)]).toEqual([mismatch, mismatch]);
        expect(yield* Queue.size(sent)).toBe(0);

        // Connections opened under the old pin close only when the pin changes.
        const closedBefore = [native.defaultSession.closed, preview.closed];
        yield* Effect.promise(() =>
          trust({ origin: "https://relay.example", hostKeyPin: hostPin }),
        );
        expect([native.defaultSession.closed, preview.closed]).toEqual(closedBefore);
        yield* Effect.promise(() =>
          trust({ origin: "https://relay.example", hostKeyPin: otherPin }),
        );
        expect([native.defaultSession.closed, preview.closed]).toEqual(
          closedBefore.map((closed) => closed + 1),
        );
        expect(yield* Effect.promise(() => verify(preview, "relay.example", otherCert))).toBe(0);
      }),
    ).pipe(
      Effect.provide([
        ElectronApp.layer,
        HostKeyPins.layer,
        Layer.mock(ElectronWindow.ElectronWindow, {
          sendAll: (channel, ...args) => Queue.offer(sent, [channel, args[0]]).pipe(Effect.asVoid),
        }),
        DesktopIpc.layerTest({
          handle: (channel, handler) => {
            handlers.set(channel, handler);
          },
          removeHandler: (channel) => {
            handlers.delete(channel);
          },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        }),
      ]),
    );
    expect(native.listeners.size).toBe(0);
  }),
);
