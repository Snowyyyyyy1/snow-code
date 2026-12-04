import { requireOptionalNativeModule } from "expo";

import {
  layerFromModule,
  layerPlatformWebSocket,
  type NativeModule,
} from "./nativeWebSocketClient";

const native = requireOptionalNativeModule<NativeModule>("T3WebSocket");

export const layer = native === null ? layerPlatformWebSocket : layerFromModule(native, () => true);
