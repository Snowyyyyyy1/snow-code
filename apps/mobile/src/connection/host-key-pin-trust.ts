import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { m } from "../i18n/messages";
import { HostKeyMismatchError, trustPinnedHost } from "../native/hostKeyTransport";

const isHostKeyMismatch = Schema.is(HostKeyMismatchError);

// A changed key blocks the connection with a re-pair prompt; the supervisor does not retry a blocked one.
export const layerHostKeyPinTrust = Layer.succeed(
  ClientCapabilities.HostKeyPinTrust,
  ClientCapabilities.HostKeyPinTrust.of({
    pinsEachPort: true,
    trust: Effect.fn("ClientCapabilities.HostKeyPinTrust.trust")(({ origin, hostKeyPin }) =>
      Effect.tryPromise({
        try: () => trustPinnedHost(origin, hostKeyPin),
        catch: (error) =>
          new ConnectionBlockedError({
            reason: isHostKeyMismatch(error) ? "configuration" : "unsupported",
            hop: "device",
            ...(isHostKeyMismatch(error) ? { failureCause: "host_key_mismatch" as const } : {}),
            detail: isHostKeyMismatch(error)
              ? m(msg("The host key changed. Pair this environment again with a new link."))
              : m(msg("This app could not start host key verification.")),
          }),
      }),
    ),
  }),
);
