/**
 * [INPUT]: The Expo module registry in the mobile app.
 * [OUTPUT]: The installed T3HostKey module, when available.
 * [POS]: Metro's native entry point for the pin registry and forwarders.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { requireOptionalNativeModule } from "expo";

import type { HostKeyModule } from "./hostKeyModule";

export const hostKeyModule = requireOptionalNativeModule<HostKeyModule>("T3HostKey");
