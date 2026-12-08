import { buildHostedPairingUrl } from "../../hostedPairing";
import { setE2eePairingSecretOnUrl, setPairingTokenOnUrl } from "@t3tools/shared/remote";

export function resolveDesktopPairingUrl(
  endpointUrl: string,
  credential: string,
  e2eePairingSecret?: string,
): string {
  const url = new URL(endpointUrl);
  url.pathname = "/pair";
  const withToken = setPairingTokenOnUrl(url, credential);
  return (
    e2eePairingSecret ? setE2eePairingSecretOnUrl(withToken, e2eePairingSecret) : withToken
  ).toString();
}

export function resolveHostedPairingUrl(
  endpointUrl: string,
  credential: string,
  e2eePairingSecret?: string,
): string | null {
  const url = new URL(endpointUrl);
  if (url.protocol !== "https:") {
    return null;
  }

  return buildHostedPairingUrl({
    host: endpointUrl,
    token: credential,
    ...(e2eePairingSecret ? { e2eePairingSecret } : {}),
  });
}
