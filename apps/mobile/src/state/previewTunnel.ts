import { createPreviewTunnelUrlReader } from "@t3tools/client-runtime/state/previewTunnel";
import type { EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { pinnedHostUrl } from "../native/hostKeyTransport";
import { appAtomRegistry } from "./atom-registry";
import { environmentSession } from "./session";

const readPreviewTunnelUrlDirect = createPreviewTunnelUrlReader({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
});

/** The environment's tunnel WebSocket URL with a live media ticket, pinned through the loopback forwarder when needed. */
export async function readPreviewTunnelUrl(environmentId: EnvironmentId): Promise<string | null> {
  const url = await readPreviewTunnelUrlDirect(environmentId);
  return url === null ? null : pinnedHostUrl(url);
}
