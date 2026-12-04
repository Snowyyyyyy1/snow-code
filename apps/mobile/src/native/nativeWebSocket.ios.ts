import * as Socket from "effect/socket/Socket";
import { requireOptionalNativeModule } from "expo";

import { layerFromModule, type NativeModule } from "./nativeWebSocketClient";

const native = requireOptionalNativeModule<NativeModule>("T3WebSocket");

export const layer =
  native === null ? Socket.layerWebSocketConstructorGlobal : layerFromModule(native, () => true);
