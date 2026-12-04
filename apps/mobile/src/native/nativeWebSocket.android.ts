import { requireOptionalNativeModule } from "expo";

import { isPinnedSocket } from "./hostKeyTransport";
import {
  layerFromModule,
  layerPlatformWebSocket,
  type NativeModule,
} from "./nativeWebSocketClient";

const native = requireOptionalNativeModule<NativeModule>("T3HostKey");

export const layer =
  native === null ? layerPlatformWebSocket : layerFromModule(native, isPinnedSocket);
