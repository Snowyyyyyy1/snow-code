import { requireOptionalNativeModule } from "expo";

import type { HostKeyModule } from "./hostKeyModule";

export const hostKeyModule = requireOptionalNativeModule<HostKeyModule>("T3HostKey");
