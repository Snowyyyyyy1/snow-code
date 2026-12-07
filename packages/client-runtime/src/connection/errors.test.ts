import { RelayEnvironmentConnectNotAuthorizedError } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import { EnvironmentAuthInvalidError } from "@t3tools/contracts";

import {
  isHostCredentialRefusal,
  mapManagedRelayError,
  mapRemoteEnvironmentError,
} from "./errors.ts";
import { ManagedRelayRequestFailedError } from "../relay/managedRelay.ts";

describe("mapManagedRelayError", () => {
  it("retries a tunnel that is still being set up, and blocks other refusals", () => {
    const mapConnectRefusal = (reason: RelayEnvironmentConnectNotAuthorizedError["reason"]) => {
      const relayError = new RelayEnvironmentConnectNotAuthorizedError({
        code: "environment_connect_not_authorized",
        reason,
        traceId: "trace-connect-refused",
      });
      return mapManagedRelayError(
        new ManagedRelayRequestFailedError({
          action: "connect relay environment",
          cause: relayError,
          relayError,
        }),
      );
    };

    expect(mapConnectRefusal("managed_endpoint_allocation_not_ready")).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "endpoint-unavailable",
      detail: "The environment's T3 Connect tunnel is still being set up.",
      traceId: "trace-connect-refused",
    });
    expect(mapConnectRefusal("endpoint_provider_not_managed")).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "permission",
      detail: expect.stringContaining("turn T3 Connect on"),
    });
    expect(mapConnectRefusal(undefined)).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "permission",
    });
  });
});

describe("mapRemoteEnvironmentError", () => {
  it("keeps a DPoP clock failure apart from a refused credential", () => {
    const error = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        dpopFailureReason: "time_window",
        traceId: "trace-1",
      }),
    );
    expect(error).toMatchObject({ _tag: "ConnectionBlockedError", failureCause: "clock_skew" });
    expect(isHostCredentialRefusal(error)).toBe(false);
  });
});
