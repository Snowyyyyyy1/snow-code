import { useAtomSet } from "@effect/atom-react";
import {
  connectionRouteId,
  connectionRoutes,
  relocationCandidate,
} from "@t3tools/client-runtime/connection";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import type { EnvironmentId } from "@t3tools/contracts";

import { environmentCatalog } from "../connection/catalog";
import { linkedEnvironmentPrefillAtom } from "../features/connection/linkedEnvironmentPrefill";
import { type EnvironmentPresentation, useEnvironments } from "./environments";
import { useConnectLinkedEnvironment } from "./linkedThread";
import { useAtomCommand } from "./use-atom-command";

/** A connected environment that can link this app to the others, or null when none is connected. */
export function useLinkingEnvironment(excluding: EnvironmentId): EnvironmentId | null {
  const { environments } = useEnvironments();
  return (
    environments.find(
      (environment) =>
        environment.environmentId !== excluding &&
        environment.connection.phase === "connected" &&
        offersLinkedEnvironments(environment.serverConfig),
    )?.environmentId ?? null
  );
}

/**
 * Pairs a moved environment again at its new address, then removes the address that moved. The
 * environment `viaEnvironmentId` asks for the pairing when it links there with full access;
 * otherwise `manual` runs so the add-environment screen opens for the user's own code.
 */
export function usePairMovedEnvironmentAgain(
  environment: Pick<EnvironmentPresentation, "environmentId" | "label" | "entry">,
  viaEnvironmentId: EnvironmentId | null,
  relocated: string,
) {
  const { environmentId, label, entry } = environment;
  const setPrefill = useAtomSet(linkedEnvironmentPrefillAtom);
  const removeRoute = useAtomCommand(environmentCatalog.removeRoute, "route removal");
  const { state, connect } = useConnectLinkedEnvironment({
    viaEnvironmentId: viaEnvironmentId ?? environmentId,
    environmentId,
    label,
  });
  const pairAgain = async () => {
    if (viaEnvironmentId === null) {
      setPrefill({ environmentId, label, host: relocated });
      return { type: "manual" as const, host: relocated };
    }
    const outcome = await connect();
    if (outcome.type === "connected") {
      for (const route of connectionRoutes(entry)) {
        if (relocationCandidate(entry, route) === relocated) {
          await removeRoute({ environmentId, routeId: connectionRouteId(route.target) });
        }
      }
    } else if (outcome.type === "manual" && outcome.host === null) {
      setPrefill({ environmentId, label, host: relocated });
    }
    return outcome;
  };
  return { state, pairAgain };
}
