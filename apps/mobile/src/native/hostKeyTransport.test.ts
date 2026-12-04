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
}));
vi.mock("./hostKeyModule", () => ({ hostKeyModule: native }));

import {
  fetchPinnedHost,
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
