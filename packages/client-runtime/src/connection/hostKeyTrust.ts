import type { HostKeyPin } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import { translatableDetail } from "../errors/translatable.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { ConnectionBlockedError } from "./model.ts";

/** Hands a pinned host's key to this device's transport before any request reaches the host. */
export const trustHostKey = Effect.fn("clientRuntime.connection.trustHostKey")(function* (
  httpBaseUrl: string,
  hostKeyPin: HostKeyPin | undefined,
) {
  if (hostKeyPin === undefined) return;
  const pinTrust = yield* Effect.serviceOption(ClientCapabilities.HostKeyPinTrust);
  if (Option.isNone(pinTrust)) {
    return yield* new ConnectionBlockedError({
      reason: "unsupported",
      ...translatableDetail(
        msg("This environment only accepts devices that check its host key. Open it in the app."),
      ),
    });
  }
  yield* pinTrust.value.trust({ origin: new URL(httpBaseUrl).origin, hostKeyPin });
});
