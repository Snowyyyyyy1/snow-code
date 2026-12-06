import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";
import { vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  trust: vi.fn<
    (
      origin: string,
      pin: string,
    ) => Promise<{
      forwarderOrigin: string;
      token: string;
      mismatch: boolean;
    }>
  >(),
  hasMismatch: vi.fn<(origin: string) => boolean>(),
  isPinned: vi.fn<(origin: string) => boolean>(),
  forwarder: vi.fn<(origin: string) => { forwarderOrigin: string; token: string } | null>(),
  ensureForwarder:
    vi.fn<(origin: string) => Promise<{ forwarderOrigin: string; token: string } | null>>(),
  addListener:
    vi.fn<
      (
        event: "forwarderChanged",
        listener: (event: { origin: string; forwarderOrigin: string; token: string }) => void,
      ) => { remove(): void }
    >(),
}));
vi.mock("./hostKeyModule", () => ({ hostKeyModule: native }));

import {
  fetchPinnedHost,
  HostKeyForwarderUnavailableError,
  HostKeyMismatchError,
  isPinnedSocket,
  pinnedHostUrl,
  trustPinnedHost,
} from "./hostKeyTransport";
import {
  layerFromModule,
  layerPlatformWebSocket,
  type NativeModule,
} from "./nativeWebSocketClient";

const key = `sha256/${"a".repeat(43)}`;
const forwarder = { forwarderOrigin: "http://127.0.0.1:12345", token: "launch-token" };

it("only rewrites the paired TLS origin and retains the signed path, query, and fragment", async () => {
  const origin = "https://relay.test:8443";
  native.trust.mockResolvedValueOnce({ ...forwarder, mismatch: false });
  await trustPinnedHost(`${origin}/`, key);
  expect(native.trust).toHaveBeenCalledWith(origin, key);

  expect(pinnedHostUrl(`${origin}/assets/clip%20one.mp4?ticket=a%2Fb#t=5`)).toBe(
    "http://127.0.0.1:12345/launch-token/assets/clip%20one.mp4?ticket=a%2Fb#t=5",
  );
  expect(pinnedHostUrl("wss://relay.test:8443/stream?ticket=value")).toBe(
    "ws://127.0.0.1:12345/launch-token/stream?ticket=value",
  );
  expect(isPinnedSocket("wss://relay.test:8443/ws")).toBe(true);
  for (const url of [
    "https://relay.test/asset",
    "https://relay.test.evil.test:8443/asset",
    "http://relay.test:8443/asset",
    "ws://relay.test:8443/ws",
    "file:///local/asset",
  ]) {
    expect(pinnedHostUrl(url)).toBe(url);
    expect(isPinnedSocket(url)).toBe(false);
  }
});

it("sends an authenticated Request through the forwarder with its method, headers and body", async () => {
  const origin = "https://rpc.test";
  native.trust.mockResolvedValueOnce({ ...forwarder, mismatch: false });
  native.hasMismatch.mockReturnValue(false);
  await trustPinnedHost(origin, key);
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const request = new Request(input);
    return Response.json({
      url: request.url,
      method: request.method,
      authorization: request.headers.get("Authorization"),
      body: await request.text(),
    });
  });
  vi.stubGlobal("fetch", fetch);
  try {
    const response = await fetchPinnedHost(
      new Request(`${origin}/oauth/token`, {
        method: "POST",
        headers: { Authorization: "Bearer fixture" },
        body: "code=fixture",
      }),
    );
    expect(await response.json()).toEqual({
      url: "http://127.0.0.1:12345/launch-token/oauth/token",
      method: "POST",
      authorization: "Bearer fixture",
      body: "code=fixture",
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("surfaces a refusal from the handshake and blocks later fetches until a new pin is installed", async () => {
  const origin = "https://changed.test";
  native.trust.mockResolvedValueOnce({ ...forwarder, mismatch: false });
  native.hasMismatch.mockReturnValueOnce(false).mockReturnValue(true);
  await trustPinnedHost(origin, key);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(new Response(null, { status: 502 }));
  vi.stubGlobal("fetch", fetch);
  try {
    await expect(fetchPinnedHost(`${origin}/descriptor`)).rejects.toBeInstanceOf(
      HostKeyMismatchError,
    );
    await expect(fetchPinnedHost(`${origin}/descriptor`)).rejects.toBeInstanceOf(
      HostKeyMismatchError,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    native.trust.mockResolvedValueOnce({ ...forwarder, mismatch: true });
    await expect(trustPinnedHost(origin, key)).rejects.toBeInstanceOf(HostKeyMismatchError);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.effect("never opens a pinned origin on the platform WebSocket, which cannot check the key", () =>
  Effect.gen(function* () {
    native.trust.mockResolvedValueOnce({ ...forwarder, mismatch: false });
    yield* Effect.promise(() => trustPinnedHost("https://socket.test", key));
    const opened: Array<string> = [];
    vi.stubGlobal(
      "WebSocket",
      vi.fn(function (url: string) {
        opened.push(url);
      }),
    );
    const nativeModule: NativeModule = {
      connect: vi.fn(() => 1),
      sendText: vi.fn(),
      sendBinary: vi.fn(),
      close: vi.fn(),
      addListener: vi.fn(() => ({ remove: () => undefined })),
    };
    for (const layer of [layerPlatformWebSocket, layerFromModule(nativeModule, () => false)]) {
      const construct = yield* Socket.WebSocketConstructor.use((make) => Effect.succeed(make)).pipe(
        Effect.provide(layer),
        Effect.scoped,
      );
      expect(() => construct("wss://socket.test/ws")).toThrow(/host key/);
      construct("wss://unpinned.test/ws");
    }
    expect(opened).toEqual(["wss://unpinned.test/ws", "wss://unpinned.test/ws"]);
    expect(nativeModule.connect).not.toHaveBeenCalled();
  }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals()))),
);

it("recovers a pinned route from the native registry after the reload dropped the JS table", () => {
  const origin = "https://recovered.test";
  native.isPinned.mockImplementation((candidate) => candidate === origin);
  native.forwarder.mockImplementation((candidate) => (candidate === origin ? forwarder : null));
  try {
    expect(pinnedHostUrl(`${origin}/media/clip.mp4?ticket=1`)).toBe(
      "http://127.0.0.1:12345/launch-token/media/clip.mp4?ticket=1",
    );
    expect(native.forwarder).toHaveBeenCalledTimes(1);
    // The recovered forwarder is cached, so later rewrites stay off the bridge.
    expect(pinnedHostUrl(`${origin}/media/other.mp4`)).toBe(
      "http://127.0.0.1:12345/launch-token/media/other.mp4",
    );
    expect(native.forwarder).toHaveBeenCalledTimes(1);
  } finally {
    native.isPinned.mockReset();
    native.forwarder.mockReset();
  }
});

it("fails closed when a pinned origin has no live forwarder instead of falling back to system trust", () => {
  const origin = "https://dropped-forwarder.test";
  native.isPinned.mockImplementation((candidate) => candidate === origin);
  native.forwarder.mockReturnValue(null);
  try {
    expect(() => pinnedHostUrl(`${origin}/media/clip.mp4`)).toThrow(
      HostKeyForwarderUnavailableError,
    );
    // Pinned sockets still route to the native pinned WebSocket, which checks the key itself.
    expect(isPinnedSocket(`wss://dropped-forwarder.test/ws`)).toBe(true);
  } finally {
    native.isPinned.mockReset();
    native.forwarder.mockReset();
  }
});

it("passes unpinned origins through without rewriting and caches the negative answer", () => {
  const origin = "https://plain-unpinned.test";
  native.isPinned.mockReturnValue(false);
  try {
    expect(pinnedHostUrl(`${origin}/media/clip.mp4`)).toBe(`${origin}/media/clip.mp4`);
    expect(pinnedHostUrl(`${origin}/media/other.mp4`)).toBe(`${origin}/media/other.mp4`);
    expect(native.isPinned).toHaveBeenCalledTimes(1);
    expect(isPinnedSocket(`wss://plain-unpinned.test/ws`)).toBe(false);
    expect(native.isPinned).toHaveBeenCalledTimes(1);
  } finally {
    native.isPinned.mockReset();
  }
});

it("refreshes the cached port and retries once when a pinned fetch hits a dead loopback port", async () => {
  const origin = "https://rebound.test";
  const reboundForwarder = { forwarderOrigin: "http://127.0.0.1:54321", token: "launch-token" };
  native.trust.mockResolvedValueOnce({ ...forwarder, mismatch: false });
  native.hasMismatch.mockReturnValue(false);
  native.ensureForwarder.mockResolvedValueOnce(reboundForwarder);
  await trustPinnedHost(origin, key);

  const seenUrls: Array<string> = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    seenUrls.push(url);
    if (seenUrls.length === 1) throw new TypeError("Network request failed");
    return Response.json({ ok: true });
  });
  vi.stubGlobal("fetch", fetch);
  try {
    const response = await fetchPinnedHost(`${origin}/api/environment/descriptor`);
    expect(await response.json()).toEqual({ ok: true });
    expect(seenUrls).toEqual([
      "http://127.0.0.1:12345/launch-token/api/environment/descriptor",
      "http://127.0.0.1:54321/launch-token/api/environment/descriptor",
    ]);
    expect(pinnedHostUrl(`${origin}/api/next`)).toBe(
      "http://127.0.0.1:54321/launch-token/api/next",
    );
  } finally {
    vi.unstubAllGlobals();
    native.ensureForwarder.mockReset();
  }
});
