import { IrohDirectEndpoint } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopIroh from "../../iroh/DesktopIroh.ts";
import { OPEN_IROH_FORWARDER_CHANNEL } from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const openIrohForwarder = DesktopIpc.makeIpcMethod({
  channel: OPEN_IROH_FORWARDER_CHANNEL,
  payload: Schema.Struct({
    endpoint: IrohDirectEndpoint,
    timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })),
  }),
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.iroh.openForwarder")(function* (input) {
    const iroh = yield* DesktopIroh.DesktopIroh;
    return yield* iroh.open(input);
  }),
});
