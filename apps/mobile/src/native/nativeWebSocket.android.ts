import * as Socket from "effect/socket/Socket";
import { requireOptionalNativeModule } from "expo";

import { isPinnedSocket } from "./hostKeyTransport";
import { layerFromModule, type NativeModule } from "./nativeWebSocketClient";

const native = requireOptionalNativeModule<NativeModule>("T3HostKey");

export const layer =
  native === null
    ? Socket.layerWebSocketConstructorGlobal
    : layerFromModule(native, isPinnedSocket);
