import type {
  DesktopHostKeyPinMismatch,
  DesktopHostKeyPinTrustResult,
  HostKeyPin,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { hostKeyPinOfPem } from "./pinnedTls.ts";

const VerifyResult = { accept: 0, reject: -2, chromium: -3 } as const;
type VerifyResult = (typeof VerifyResult)[keyof typeof VerifyResult];

export interface HostKeyVerdict {
  readonly result: VerifyResult;
  readonly mismatches: ReadonlyArray<DesktopHostKeyPinMismatch>;
}

interface HostPin {
  readonly pin: HostKeyPin;
  readonly origins: Set<string>;
  refused: boolean;
}

// Chromium supplies a hostname without a port or IPv6 brackets. Ports cannot have different pins.
const bareHostname = (hostname: string) => hostname.replace(/^\[|\]$|\.$/g, "").toLowerCase();
const hostnameOf = (origin: string) => bareHostname(new URL(origin).hostname);

export class HostKeyPins extends Context.Service<
  HostKeyPins,
  {
    readonly trust: (origin: string, pin: HostKeyPin) => DesktopHostKeyPinTrustResult;
    readonly pinFor: (origin: string) => Option.Option<HostKeyPin>;
    readonly verify: (hostname: string, certificatePem: string) => HostKeyVerdict;
    readonly recordMismatch: (
      origin: string,
      expected: HostKeyPin,
      presented: HostKeyPin | null,
    ) => ReadonlyArray<DesktopHostKeyPinMismatch>;
  }
>()("@t3tools/desktop/hostKeys/HostKeyPins") {}

export const make = (): HostKeyPins["Service"] => {
  const pins = new Map<string, HostPin>();
  const verifiedHosts = new Set<string>();
  const recordMismatch = (hostname: string, expected: HostKeyPin, presented: HostKeyPin | null) => {
    const entry = pins.get(hostname);
    if (entry?.pin !== expected || entry.refused) return [];
    entry.refused = true;
    return [...entry.origins].map((origin) => ({
      origin,
      hostKeyPin: expected,
      presentedKeyPin: presented,
    }));
  };
  return HostKeyPins.of({
    trust: (origin, pin) => {
      const hostname = hostnameOf(origin);
      const current = pins.get(hostname);
      if (current?.pin === pin) {
        current.origins.add(origin);
        return current.refused ? "mismatch" : "trusted";
      }
      if (current !== undefined && (current.origins.size > 1 || !current.origins.has(origin))) {
        return "hostname-conflict";
      }
      // Requests may still be starting under an acknowledged pin. Chromium also caches verdicts
      // across socket closure and verifier reinstallation, so changing policy requires a fresh run.
      if (current !== undefined || verifiedHosts.has(hostname)) return "restart-required";
      pins.set(hostname, { pin, origins: new Set([origin]), refused: false });
      return "trusted";
    },
    pinFor: (origin) => Option.fromNullishOr(pins.get(hostnameOf(origin))?.pin),
    verify: (hostname, certificatePem) => {
      const host = bareHostname(hostname);
      verifiedHosts.add(host);
      const entry = pins.get(host);
      if (entry === undefined) return { result: VerifyResult.chromium, mismatches: [] };
      const presented = hostKeyPinOfPem(certificatePem);
      if (presented === entry.pin) return { result: VerifyResult.accept, mismatches: [] };
      return {
        result: VerifyResult.reject,
        mismatches: recordMismatch(host, entry.pin, presented),
      };
    },
    recordMismatch: (origin, expected, presented) =>
      recordMismatch(hostnameOf(origin), expected, presented),
  });
};

export const layer = Layer.effect(HostKeyPins, Effect.sync(make));
