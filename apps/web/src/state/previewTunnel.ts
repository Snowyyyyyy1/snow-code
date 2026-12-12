/**
 * [INPUT]: depends on the current connection from the environment session.
 * [OUTPUT]: provides readPreviewTunnelAccess, which builds credentials for each dial.
 * [POS]: binds the shared reader from client-runtime to the web state registry.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { createPreviewTunnelAccessReader } from "@t3tools/client-runtime/state/previewTunnel";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

export const readPreviewTunnelAccess = createPreviewTunnelAccessReader({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
});
