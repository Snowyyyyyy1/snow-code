import type { DesktopHostKeyPinMismatch, HostKeyPin } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { hostKeyPinOfPem } from "./pinnedTls.ts";

/** What Electron's certificate verify proc answers. */
const VerifyResult = {
  /** Accept: skips Chromium's chain, hostname and expiry checks, so only a pin match returns it. */
  accept: 0,
  reject: -2,
  /** Chromium's own verification decides. */
  chromium: -3,
} as const;
type VerifyResult = (typeof VerifyResult)[keyof typeof VerifyResult];

export interface HostKeyVerdict {
  readonly result: VerifyResult;
  /** One entry per pinned origin on the hostname when the key matched none of them. */
  readonly mismatches: ReadonlyArray<DesktopHostKeyPinMismatch>;
}

// Chromium hands the verify proc an IPv6 literal without brackets; URL.hostname keeps them.
const bareHostname = (hostname: string) => hostname.replace(/^\[|\]$/g, "").toLowerCase();

/**
 * Pins by origin for this run; the renderer hands one over before each request. Chromium verifies
 * and caches per certificate and hostname, not port, so all origins on a hostname share pins: a
 * key matching any is accepted on every port, any other key is refused on all.
 */
export class HostKeyPins extends Context.Service<
  HostKeyPins,
  {
    /** Pins `origin` to `hostKeyPin`, replacing its earlier pin. True when the pin changed. */
    readonly trust: (origin: string, hostKeyPin: HostKeyPin) => boolean;
    readonly pinFor: (origin: string) => Option.Option<HostKeyPin>;
    /** The verify proc's answer for the leaf certificate a host presented. */
    readonly verify: (hostname: string, certificatePem: string) => HostKeyVerdict;
  }
>()("@t3tools/desktop/hostKeys/HostKeyPins") {}

export const make = (): HostKeyPins["Service"] => {
  const pins = new Map<string, HostKeyPin>();
  return HostKeyPins.of({
    trust: (origin, hostKeyPin) => {
      const changed = pins.get(origin) !== hostKeyPin;
      pins.set(origin, hostKeyPin);
      return changed;
    },
    pinFor: (origin) => Option.fromNullishOr(pins.get(origin)),
    verify: (hostname, certificatePem) => {
      const host = bareHostname(hostname);
      const pinned = [...pins].filter(
        ([origin]) => bareHostname(new URL(origin).hostname) === host,
      );
      if (pinned.length === 0) return { result: VerifyResult.chromium, mismatches: [] };
      const presented = hostKeyPinOfPem(certificatePem);
      if (pinned.some(([, hostKeyPin]) => hostKeyPin === presented)) {
        return { result: VerifyResult.accept, mismatches: [] };
      }
      return {
        result: VerifyResult.reject,
        mismatches: pinned.map(([origin, hostKeyPin]) => ({
          origin,
          hostKeyPin,
          presentedKeyPin: presented,
        })),
      };
    },
  });
};

export const layer = Layer.effect(HostKeyPins, Effect.sync(make));
