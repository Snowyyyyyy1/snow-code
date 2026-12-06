import type { HostKeyPin } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ClientCapabilities from "../platform/capabilities.ts";
import { trustHostKey } from "./hostKeyTrust.ts";

const PIN = `sha256/${"B".repeat(43)}` as HostKeyPin;

describe("trustHostKey", () => {
  it.effect("does nothing for an environment without a pin", () =>
    trustHostKey("https://mini.relay.example.test/", undefined),
  );

  it.effect("refuses a pinned environment on a client that cannot check the pin", () =>
    Effect.gen(function* () {
      const error = yield* trustHostKey("https://mini.relay.example.test/", PIN).pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "unsupported" });
    }),
  );

  it.effect("hands the transport the pin for the environment's origin", () =>
    Effect.gen(function* () {
      const trusted: Array<{ readonly origin: string; readonly hostKeyPin: HostKeyPin }> = [];
      yield* trustHostKey("https://mini.relay.example.test:8443/base/", PIN).pipe(
        Effect.provideService(
          ClientCapabilities.HostKeyPinTrust,
          ClientCapabilities.HostKeyPinTrust.of({
            pinsEachPort: true,
            trust: (input) => Effect.sync(() => void trusted.push(input)),
          }),
        ),
      );

      expect(trusted).toEqual([
        { origin: "https://mini.relay.example.test:8443", hostKeyPin: PIN },
      ]);
    }),
  );
});
