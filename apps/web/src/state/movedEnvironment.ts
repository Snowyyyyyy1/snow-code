import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  connectionRouteId,
  connectionRoutes,
  relocationCandidate,
} from "@t3tools/client-runtime/connection";
import { useNavigate } from "@tanstack/react-router";

import { environmentCatalog } from "../connection/catalog";
import type { EnvironmentPresentation } from "./environments";
import { addEnvironmentPrefillAtom, usePairThroughLink } from "./linkedThreadView";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { useAtomCommand } from "./use-atom-command";

/**
 * Pairs a moved environment again at its new address, then removes the address that moved. This
 * device's own environment asks for the pairing when it links there with full access; otherwise
 * the add-environment dialog opens with the new address filled in.
 */
export function usePairMovedEnvironmentAgain() {
  const navigate = useNavigate();
  const setPrefill = useAtomSet(addEnvironmentPrefillAtom);
  const pairThroughLink = usePairThroughLink(useAtomValue(primaryEnvironmentIdAtom));
  const removeRoute = useAtomCommand(environmentCatalog.removeRoute, "Remove route");
  return async (environment: EnvironmentPresentation, relocated: string) => {
    const { environmentId, entry } = environment;
    const moved = connectionRoutes(entry).filter(
      (route) => relocationCandidate(entry, route) === relocated,
    );
    const outcome = await pairThroughLink({ environmentId, label: environment.label });
    if (outcome.type === "connected") {
      for (const route of moved) {
        await removeRoute({ environmentId, routeId: connectionRouteId(route.target) });
      }
      return;
    }
    setPrefill({
      environmentId,
      label: outcome.label,
      host: outcome.type === "manual" ? (outcome.host ?? relocated) : relocated,
    });
    void navigate({ to: "/settings/connections" });
  };
}
