import { expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  pinned: new Set<string>(),
  listening: true,
  mismatch: false,
}));
vi.mock("./native.ts", () => ({
  t3Platform: () => ({
    trustHostKey: async (origin: string) => {
      native.pinned.add(origin);
      return { forwarderOrigin: "http://127.0.0.1:41234", token: "launch-token", mismatch: false };
    },
    isHostKeyPinned: (origin: string) => native.pinned.has(origin),
    hostKeyMismatch: () => native.mismatch,
    hostKeyForwarder: () =>
      native.listening
        ? { forwarderOrigin: "http://127.0.0.1:41234", token: "launch-token", mismatch: false }
        : undefined,
  }),
}));

import {
  HostKeyForwarderUnavailableError,
  HostKeyMismatchError,
  isPinnedForwarderUrl,
  isPinnedSocket,
  pinnedHostFetch,
  pinnedHostUrlOrNull,
  pinnedHubAccess,
  trustPinnedHost,
} from "./hostKeyTransport.ts";

const pin = `sha256/${"a".repeat(43)}`;

it("sends only the pinned origin through its forwarder and fails closed without one", async () => {
  const seen: Array<string> = [];
  const fetch = pinnedHostFetch(async (input) => {
    seen.push(String(input));
    return new Response("ok");
  });
  await trustPinnedHost("https://192.168.1.10:3774/", pin);

  await fetch("https://192.168.1.10:3774/api/auth/session?x=1");
  await fetch("https://192.168.1.10/api/auth/session");
  await fetch("http://192.168.1.10:3774/api/auth/session");
  expect(seen).toEqual([
    "http://127.0.0.1:41234/launch-token/api/auth/session?x=1",
    "https://192.168.1.10/api/auth/session",
    "http://192.168.1.10:3774/api/auth/session",
  ]);
  expect(isPinnedSocket("wss://192.168.1.10:3774/ws")).toBe(true);
  expect(isPinnedSocket("ws://192.168.1.10:3774/ws")).toBe(false);

  // A pin that outlived a JS reload has no forwarder until the next trust; nothing may bypass it.
  native.pinned.add("https://mini.example.com");
  native.listening = false;
  await expect(fetch("https://mini.example.com/api/auth/session")).rejects.toBeInstanceOf(
    HostKeyForwarderUnavailableError,
  );

  native.mismatch = true;
  await expect(fetch("https://192.168.1.10:3774/api/auth/session")).rejects.toBeInstanceOf(
    HostKeyMismatchError,
  );
});

it("gives native sockets a ws: forwarder address and marks forwarder URLs as app-private", async () => {
  native.mismatch = false;
  native.listening = true;
  await trustPinnedHost("https://192.168.1.10:3774/", pin);

  const access = pinnedHubAccess({
    httpBase: "https://192.168.1.10:3774/hub",
    wsBase: "wss://192.168.1.10:3774/hub/ws?t=1",
  });
  expect(access).toEqual({
    httpBase: "http://127.0.0.1:41234/launch-token/hub",
    wsBase: "ws://127.0.0.1:41234/launch-token/hub/ws?t=1",
  });
  expect(isPinnedForwarderUrl(access.httpBase)).toBe(true);
  expect(isPinnedForwarderUrl("https://192.168.1.10:3774/hub")).toBe(false);
});

it("gives a pinned host's file URL only through a live forwarder", async () => {
  native.mismatch = false;
  native.listening = true;
  await trustPinnedHost("https://192.168.1.10:3774/", pin);
  const pdf = "https://192.168.1.10:3774/api/assets/signed/a.pdf?sig=1";

  expect(pinnedHostUrlOrNull(pdf)).toBe(
    "http://127.0.0.1:41234/launch-token/api/assets/signed/a.pdf?sig=1",
  );
  expect(pinnedHostUrlOrNull("https://relay.example.com/a.pdf")).toBe(
    "https://relay.example.com/a.pdf",
  );
  // A pin that outlived a JS reload has no forwarder until the next trust.
  native.pinned.add("https://lost.example.com");
  native.listening = false;
  expect(pinnedHostUrlOrNull("https://lost.example.com/a.pdf")).toBeNull();
});
