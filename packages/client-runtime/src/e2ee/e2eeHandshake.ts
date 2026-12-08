import {
  createClientHandshake,
  finishClientHandshake,
  type E2eeHandshakeResponse,
} from "@t3tools/shared/e2ee/handshake";
import {
  E2EE_HANDSHAKE_PATH,
  E2eeError,
  type E2eeHandshakeSuite,
  fromBase64Url,
} from "@t3tools/shared/e2ee/protocol";

import type { E2eeClientKey } from "./e2eeKeyStore.ts";

export interface PerformClientE2eeHandshakeInput {
  readonly httpBaseUrl: string;
  readonly pairingToken: string;
  readonly pairingSecret: Uint8Array | string;
  readonly environmentId: string;
  readonly suite?: E2eeHandshakeSuite;
  readonly requirePostQuantum?: boolean;
  readonly fetchFn?: typeof globalThis.fetch;
}

export const performClientE2eeHandshake = async (
  input: PerformClientE2eeHandshakeInput,
): Promise<E2eeClientKey> => {
  const fetchFn = input.fetchFn ?? globalThis.fetch;
  const secretBytes =
    typeof input.pairingSecret === "string"
      ? fromBase64Url(input.pairingSecret)
      : input.pairingSecret;

  const { request, state } = createClientHandshake({
    pairingToken: input.pairingToken,
    pairingSecret: secretBytes,
    environmentId: input.environmentId,
    ...(input.suite !== undefined ? { suite: input.suite } : {}),
  });

  const endpoint = new URL(E2EE_HANDSHAKE_PATH, input.httpBaseUrl).toString();
  const response = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify(request),
  });

  if (!response.ok) {
    throw new E2eeError(
      "auth_failed",
      `E2EE handshake failed with HTTP ${String(response.status)}.`,
    );
  }

  let parsed: Partial<E2eeHandshakeResponse>;
  try {
    parsed = (await response.json()) as Partial<E2eeHandshakeResponse>;
  } catch (cause) {
    throw new E2eeError("invalid_format", "Invalid E2EE handshake response JSON.", { cause });
  }

  if (
    typeof parsed.serverEphemeralPub !== "string" ||
    typeof parsed.serverNonce !== "string" ||
    typeof parsed.deviceKeyId !== "string" ||
    typeof parsed.serverProof !== "string"
  ) {
    throw new E2eeError("invalid_format", "Malformed E2EE handshake response payload.");
  }

  const derived = finishClientHandshake({
    state,
    response: parsed as E2eeHandshakeResponse,
    ...(input.requirePostQuantum !== undefined
      ? { requirePostQuantum: input.requirePostQuantum }
      : {}),
  });

  return {
    environmentId: input.environmentId,
    deviceKeyId: derived.deviceKeyId,
    deviceKeyIdB64u: derived.deviceKeyIdB64u,
    deviceKey: derived.deviceKey,
    suite: derived.suite,
  };
};
