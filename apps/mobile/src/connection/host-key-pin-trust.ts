import {
  ConnectionBlockedError,
  ConnectionTransientError,
} from "@t3tools/client-runtime/connection";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { m } from "../i18n/messages";
import {
  HostKeyMismatchError,
  HostKeyUnsupportedError,
  trustPinnedHost,
} from "../native/hostKeyTransport";

const isHostKeyMismatch = Schema.is(HostKeyMismatchError);
const isHostKeyUnsupported = Schema.is(HostKeyUnsupportedError);

// A changed key or missing native module blocks permanently; a transient listener bind error
// (for example during iOS background-to-foreground transition) stays retryable.
export const layerHostKeyPinTrust = Layer.succeed(
  ClientCapabilities.HostKeyPinTrust,
  ClientCapabilities.HostKeyPinTrust.of({
    pinsEachPort: true,
    trust: Effect.fn("ClientCapabilities.HostKeyPinTrust.trust")(({ origin, hostKeyPin }) =>
      Effect.tryPromise({
        try: () => trustPinnedHost(origin, hostKeyPin),
        catch: (error) => {
          if (isHostKeyMismatch(error)) {
            return new ConnectionBlockedError({
              reason: "configuration",
              hop: "device",
              failureCause: "host_key_mismatch",
              detail: m(msg("The host key changed. Pair this environment again with a new link.")),
            });
          }
          if (isHostKeyUnsupported(error)) {
            return new ConnectionBlockedError({
              reason: "unsupported",
              hop: "device",
              detail: m(msg("This app could not start host key verification.")),
            });
          }
          return new ConnectionTransientError({
            reason: "network",
            hop: "device",
            detail: m(msg("This app could not start host key verification.")),
          });
        },
      }),
    ),
  }),
);
