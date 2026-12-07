import type {
  DesktopHostKeyPinMismatch,
  DesktopHostKeyPinTrustResult,
  HostKeyPin,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { hostKeyPinOfPem } from "./pinnedTls.ts";

const VerifyResult = { accept: 0, reject: -2, chromium: -3 } as const;
type VerifyResult = (typeof VerifyResult)[keyof typeof VerifyResult];

export interface HostKeyVerdict {
  readonly result: VerifyResult;
  readonly mismatches: ReadonlyArray<DesktopHostKeyPinMismatch>;
}

export type HostKeyPinLookup =
  | { readonly state: "unpinned" }
  | { readonly state: "pinned"; readonly pin: HostKeyPin }
  /** The pin changed after Chromium decided this hostname. Only a restart clears that decision. */
  | { readonly state: "revoked" };

interface PinnedHost {
  readonly kind: "pinned";
  readonly pin: HostKeyPin;
  readonly origins: Set<string>;
  refused: boolean;
}

interface RevokedHost {
  readonly kind: "revoked";
  readonly origins: Set<string>;
}

// Chromium supplies a hostname without a port or IPv6 brackets. Ports cannot have different pins.
const bareHostname = (hostname: string) => hostname.replace(/^\[|\]$|\.$/g, "").toLowerCase();
const hostnameOf = (origin: string) => bareHostname(new URL(origin).hostname);

export class HostKeyPins extends Context.Service<
  HostKeyPins,
  {
    readonly trust: (origin: string, pin: HostKeyPin) => DesktopHostKeyPinTrustResult;
    readonly lookup: (origin: string) => HostKeyPinLookup;
    readonly verify: (hostname: string, certificatePem: string) => HostKeyVerdict;
    readonly recordMismatch: (
      origin: string,
      expected: HostKeyPin,
      presented: HostKeyPin | null,
    ) => ReadonlyArray<DesktopHostKeyPinMismatch>;
    /**
     * Lets the next connection to each refused host check its key again; returns how many were
     * refused. A captive portal or a MITM proxy presents another key only while this device sits
     * behind it, so a network change or a user retry earns one more check. A key that still does
     * not match is refused again, as before.
     */
    readonly forgetRefusals: () => number;
  }
>()("@t3tools/desktop/hostKeys/HostKeyPins") {}

export const make = (): HostKeyPins["Service"] => {
  const hosts = new Map<string, PinnedHost | RevokedHost>();
  // Chromium keeps each verdict per certificate and hostname, and TLS resumption skips the check
  // altogether. Once Chromium decided a hostname in this process, a changed pin cannot take effect
  // until the process restarts.
  const verifiedHosts = new Set<string>();

  const pinnedHost = (pin: HostKeyPin, origin: string): PinnedHost => ({
    kind: "pinned",
    pin,
    origins: new Set([origin]),
    refused: false,
  });

  const recordMismatch = (
    host: PinnedHost,
    presented: HostKeyPin | null,
  ): ReadonlyArray<DesktopHostKeyPinMismatch> => {
    if (host.refused) return [];
    host.refused = true;
    return [...host.origins].map((origin) => ({
      origin,
      hostKeyPin: host.pin,
      presentedKeyPin: presented,
    }));
  };

  return HostKeyPins.of({
    trust: (origin, pin) => {
      const hostname = hostnameOf(origin);
      const host = hosts.get(hostname);
      if (host === undefined) {
        if (verifiedHosts.has(hostname)) {
          hosts.set(hostname, { kind: "revoked", origins: new Set([origin]) });
          return "restart-required";
        }
        hosts.set(hostname, pinnedHost(pin, origin));
        return "trusted";
      }
      if (host.kind === "pinned" && host.pin === pin) {
        host.origins.add(origin);
        return host.refused ? "mismatch" : "trusted";
      }
      if (!host.origins.has(origin) || host.origins.size > 1) return "hostname-conflict";
      // The first trust call may have already released requests using the earlier pin.
      hosts.set(hostname, { kind: "revoked", origins: host.origins });
      return "restart-required";
    },
    lookup: (origin) => {
      const host = hosts.get(hostnameOf(origin));
      if (host === undefined) return { state: "unpinned" };
      return host.kind === "pinned" ? { state: "pinned", pin: host.pin } : { state: "revoked" };
    },
    verify: (hostname, certificatePem) => {
      const host = bareHostname(hostname);
      verifiedHosts.add(host);
      const entry = hosts.get(host);
      if (entry === undefined) return { result: VerifyResult.chromium, mismatches: [] };
      if (entry.kind === "revoked") return { result: VerifyResult.reject, mismatches: [] };
      const presented = hostKeyPinOfPem(certificatePem);
      if (presented === entry.pin) return { result: VerifyResult.accept, mismatches: [] };
      return { result: VerifyResult.reject, mismatches: recordMismatch(entry, presented) };
    },
    recordMismatch: (origin, expected, presented) => {
      const host = hosts.get(hostnameOf(origin));
      if (host?.kind !== "pinned" || host.pin !== expected) return [];
      return recordMismatch(host, presented);
    },
    forgetRefusals: () => {
      let forgotten = 0;
      for (const host of hosts.values()) {
        if (host.kind === "pinned" && host.refused) {
          host.refused = false;
          forgotten += 1;
        }
      }
      return forgotten;
    },
  });
};

export const layer = Layer.effect(HostKeyPins, Effect.sync(make));
