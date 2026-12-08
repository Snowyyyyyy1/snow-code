import { HostKeyPin } from "@t3tools/contracts";
import { readHostedPairingRequest, readPairingAppLink } from "@t3tools/shared/remote";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";

// apps/mobile's features/connection/pairing.ts.

const MOBILE_PAIRING_URL_PARAM = "pairingUrl";
const isHostKeyPin = Schema.is(HostKeyPin);

function isIpLiteral(host: string): boolean {
  try {
    const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
    if (hostname.includes(":")) return true;
    const octets = hostname.split(".");
    return (
      octets.length === 4 &&
      octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
    );
  } catch {
    return false;
  }
}

export function buildPairingUrl(
  host: string,
  code: string,
  hostKeyPin?: HostKeyPin,
  ek?: string,
): string {
  const h = host.trim();
  const c = code.trim();
  if (!h) return "";
  if (!c) return h;
  const hashParams = new URLSearchParams([["token", c]]);
  if (hostKeyPin !== undefined) hashParams.set("hostKey", hostKeyPin);
  const trimmedEk = ek?.trim();
  if (trimmedEk) hashParams.set("ek", trimmedEk);
  const hash = hashParams.toString();
  try {
    const url = new URL(h.includes("://") ? h : `${isIpLiteral(h) ? "http" : "https"}://${h}`);
    // The code goes to the address shown, so a query cannot name another destination.
    url.search = "";
    url.hash = hash;
    return url.toString();
  } catch {
    return `${h}#${hash}`;
  }
}

export function parsePairingUrl(url: string): {
  readonly host: string;
  readonly code: string;
  readonly hostKey?: HostKeyPin;
  readonly ek?: string;
} {
  const trimmed = url.trim();
  if (!trimmed) return { host: "", code: "" };
  const unwrapped = readPairingAppLink(trimmed) ?? trimmed;
  try {
    const parsed = new URL(unwrapped);
    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    const rawHostKey = hashParams.get("hostKey")?.trim();
    const hostKey = rawHostKey !== undefined && isHostKeyPin(rawHostKey) ? rawHostKey : undefined;
    const rawEk = hashParams.get("ek")?.trim();
    const ek = rawEk && rawEk.length > 0 ? rawEk : undefined;
    const hosted = readHostedPairingRequest(parsed);
    if (hosted) {
      return {
        host: hosted.host.replace(/\/$/, ""),
        code: hosted.token,
        ...(hostKey === undefined ? {} : { hostKey }),
        ...(ek === undefined ? {} : { ek }),
      };
    }
    const hashToken = hashParams.get("token");
    const queryToken = parsed.searchParams.get("token");
    const code = hashToken || queryToken || "";
    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = "/";
    return {
      host: parsed.toString().replace(/\/$/, ""),
      code,
      ...(hostKey === undefined ? {} : { hostKey }),
      ...(ek === undefined ? {} : { ek }),
    };
  } catch {
    return { host: trimmed, code: "" };
  }
}

/** The pairing link in a scanned QR code: a `t3code:` deep link's `pairingUrl`, or the text. */
export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) throw new Error(m(msg("Scanned QR code did not contain a pairing URL.")));
  try {
    const url = new URL(trimmed);
    if (url.protocol === "t3code:") {
      const pairingUrl = url.searchParams.get(MOBILE_PAIRING_URL_PARAM)?.trim() ?? "";
      if (pairingUrl.length > 0) return pairingUrl;
    }
  } catch {}
  return trimmed;
}
