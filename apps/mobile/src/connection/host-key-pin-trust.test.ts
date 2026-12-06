import { expect, it } from "@effect/vitest";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import { HostKeyPin } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  trust:
    vi.fn<
      (
        origin: string,
        pin: string,
      ) => Promise<{ forwarderOrigin: string; token: string; mismatch: boolean }>
    >(),
  hasMismatch: vi.fn<(origin: string) => boolean>(),
}));
vi.mock("../native/hostKeyModule", () => ({ hostKeyModule: native }));

import { layerHostKeyPinTrust } from "./host-key-pin-trust";

const hostKeyPin = Schema.decodeSync(HostKeyPin)(`sha256/${"a".repeat(43)}`);
const forwarder = { forwarderOrigin: "http://127.0.0.1:12345", token: "launch-token" };

const trust = (origin: string) =>
  ClientCapabilities.HostKeyPinTrust.use((pins) => pins.trust({ origin, hostKeyPin })).pipe(
    Effect.provide(layerHostKeyPinTrust),
  );

it.effect("a changed host key blocks the connection with a prompt to pair again", () =>
  Effect.gen(function* () {
    native.trust.mockResolvedValueOnce({ ...forwarder, mismatch: true });
    const error = yield* Effect.flip(trust("https://changed.test"));
    expect(error).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "configuration",
      hop: "device",
      detail: "The host key changed. Pair this environment again with a new link.",
    });
  }),
);

it.effect(
  "a transient native listener failure stays retryable instead of blocking permanently",
  () =>
    Effect.gen(function* () {
      native.trust.mockRejectedValueOnce(new Error("listener failed"));
      const error = yield* Effect.flip(trust("https://broken.test"));
      expect(error).toMatchObject({
        _tag: "ConnectionTransientError",
        reason: "network",
        hop: "device",
        detail: "This app could not start host key verification.",
      });
    }),
);

it.effect("a matching host key lets the connection continue", () =>
  Effect.gen(function* () {
    native.trust.mockResolvedValueOnce({ ...forwarder, mismatch: false });
    yield* trust("https://matching.test");
    expect(native.trust).toHaveBeenLastCalledWith("https://matching.test", hostKeyPin);
  }),
);
